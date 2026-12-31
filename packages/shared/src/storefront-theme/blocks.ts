// Block variants: each block of the storefront (top bar, header, menus,
// card, listing, product page, footer) is one variant id plus strict
// settings. Variants choose structure; tokens.ts owns colour, type, space,
// radius and elevation, so no block carries a look of its own.
//
// Each variant declares, as data:
// - `settings` (a strict schema) and `defaults` (valid settings);
// - `requires`: FitConditions over the StoreShape (fit.ts); when one fails
//   the resolver uses `fallback` instead (null: the variant always fits);
// - `contrastPairs`: the text/surface pairs it paints beyond the base set;
// - `renders`: the existing storefront renderer it maps to until the phase
//   that builds its own renderer lands.
import { z } from "zod";
import type { StorefrontThemeContrastPair } from "./contrast";
import {
  STOREFRONT_NAVIGATION_SOURCES,
  has,
  type FitCondition,
} from "./fit";
import { storefrontAppValuesSchema, storefrontProductAppBlocksSchemaOf } from "./apps";
import { storefrontLinkSchema, storefrontStorePathSchema } from "./links";
import { STOREFRONT_ICON_SOURCES, storefrontFactIconsSchema, storefrontIconSchema } from "./icons";
import { storefrontPictureFitSchema } from "./picture-settings";
import { PLUGIN_ID_PATTERN } from "../plugins/ids";
import { storefrontSettingBindingsSchema, type StorefrontSettingBindings } from "./bindings";
import { STOREFRONT_PAGE_BLOCK_DEFAULT, STOREFRONT_POST_BLOCK_DEFAULT, storefrontPageBlockSchema, storefrontPostBlockSchema } from "./content-blocks";
import {
  STOREFRONT_OPTION_COLOURS, STOREFRONT_OPTION_WORDS, STOREFRONT_PRODUCT_AMOUNTS, STOREFRONT_PRODUCT_BARS, STOREFRONT_PRODUCT_BUTTONS,
  STOREFRONT_PRODUCT_DETAILS, STOREFRONT_PRODUCT_DETAILS_AT, STOREFRONT_PRODUCT_FACTS, STOREFRONT_PRODUCT_PHONE_PHOTOS, STOREFRONT_PRODUCT_PHOTOS, STOREFRONT_PRODUCT_WIDTHS,
} from "./product-layouts";
import { isCustomFieldKey, isCustomFieldNamespace } from "../custom-field-keys";
import {
  storefrontAccountBlockSchema,
  storefrontCheckoutBlockSchema,
  storefrontReceiptBlockSchema,
} from "./private-pages";

// ─── Primitives ───────────────────────────────────────────────────────────

export interface StorefrontVariantSpec<Render = unknown> {
  readonly settings: z.ZodType;
  readonly defaults: Readonly<Record<string, unknown>>;
  readonly requires: readonly FitCondition[];
  readonly fallback: string | null;
  readonly contrastPairs: readonly StorefrontThemeContrastPair[];
  readonly renders: (settings: never) => Render;
}

/** One variant: omitted parts mean no settings, no requirement, no extra pairs. */
function variant<Shape extends z.ZodRawShape = Record<never, never>, const Render = unknown>(spec: {
  settings?: Shape;
  defaults?: z.infer<z.ZodObject<Shape>>;
  requires?: readonly FitCondition[];
  fallback?: string;
  contrastPairs?: readonly StorefrontThemeContrastPair[];
  renders: Render | ((settings: z.infer<z.ZodObject<Shape>>) => Render);
}) {
  const renders = spec.renders;
  return {
    settings: z.object(spec.settings ?? ({} as Shape)).strict(),
    defaults: Object.freeze(spec.defaults ?? ({} as z.infer<z.ZodObject<Shape>>)),
    requires: spec.requires ?? [],
    fallback: spec.fallback ?? null,
    contrastPairs: spec.contrastPairs ?? [],
    renders: (typeof renders === "function"
      ? renders
      : () => renders) as (settings: z.infer<z.ZodObject<Shape>>) => Render,
  };
}

// What a chosen variant draws, for the pages that ask before the header or footer does.
export const STOREFRONT_HEADER_RENDERERS = ["classic", "centered", "marketplace", "stacked"] as const;
export const STOREFRONT_MOBILE_NAVIGATION_RENDERERS = ["drawer", "tabs"] as const;
export type StorefrontHeaderRenderer = (typeof STOREFRONT_HEADER_RENDERERS)[number];
export type StorefrontMobileNavigationRenderer = (typeof STOREFRONT_MOBILE_NAVIGATION_RENDERERS)[number];
/**
 * The one line under a card's name (left out where the product does not have
 * it: no zero states): up to three key facts, the same three in the same
 * order on every card of a list; the pack or measure; the brand or author;
 * the colours; the first words of its description.
 */
export const STOREFRONT_CARD_LINES = ["none", "facts", "pack", "brand", "colours", "words"] as const;
export type StorefrontCardLine = (typeof STOREFRONT_CARD_LINES)[number];
/**
 * What a card is: `plain`, the photo and its words under it; `box`, all of it
 * in one box that lies on the page; `tile`, photo and words on one ground, the
 * name large; `beside`, the photo at the left, facts and button at the right.
 * What the photo lies on is a choice of its own (tokens.ts `photoGround`).
 */
export const STOREFRONT_CARD_SHAPES = ["plain", "box", "tile", "beside"] as const;
/** A card beside its photo needs this much room: at most so many across, and one on a phone. */
export const STOREFRONT_BESIDE_ACROSS = 3;
export type StorefrontCardShape = (typeof STOREFRONT_CARD_SHAPES)[number];
export const STOREFRONT_CARD_WORDS = ["start", "middle"] as const;
/** `light`: as large and as light as the name; `quiet`: as large and bold, seen before the name is read (both an offer in words); `loud`: large, an offer in the sale colour with its badge on the photo. */
export const STOREFRONT_CARD_PRICES = ["light", "quiet", "loud"] as const;
/**
 * The button on a card: none (the card is one link); `plus`, round on the
 * photo; `strip`, over the foot of the photo under the pointer (a phone has
 * the plus); `full`, under the words, as wide as the card.
 */
export const STOREFRONT_CARD_BUTTONS = ["none", "plus", "strip", "full"] as const;
export type StorefrontCardButton = (typeof STOREFRONT_CARD_BUTTONS)[number];

/** A buy-box type size in CSS px at 1440 wide (desktop) and 390 wide (phone). */
export interface StorefrontCardTypeSize {
  desktop: number;
  phone: number;
}
export type StorefrontCardWeight = 400 | 500 | 600 | 700;

/** The one product card (ProductCard.astro): everything else about it is the theme's grid (tokens.ts) and the one scale of type. */
export interface StorefrontCardRenderer {
  shape: StorefrontCardShape;
  words: (typeof STOREFRONT_CARD_WORDS)[number];
  line: StorefrontCardLine;
  price: (typeof STOREFRONT_CARD_PRICES)[number];
  button: StorefrontCardButton;
}

// ─── Registries ───────────────────────────────────────────────────────────

/** The longest announcement a top bar carries (one line on a phone at 14px is about 45 characters). */
export const STOREFRONT_ANNOUNCEMENT_MAX_LENGTH = 160;

/**
 * The line above the header: an offer or a warning for everybody, its words,
 * an optional link (a navigation-safe href) and an icon before them. Without
 * words there is none.
 */
export const STOREFRONT_TOP_BAR_VARIANTS = {
  announcement: variant({
    settings: { text: z.string().trim().max(STOREFRONT_ANNOUNCEMENT_MAX_LENGTH), link: storefrontLinkSchema.nullable(), icon: storefrontIconSchema.optional() },
    defaults: { text: "", link: null },
    renders: true,
  }),
};

/**
 * How a buyer talks to the shop from its header, where a sale is made by
 * talk: `ask`, one button (WhatsApp, else a call); `call`, the number.
 */
export const STOREFRONT_HEADER_TALKS = ["none", "ask", "call"] as const;
export type StorefrontHeaderTalk = (typeof STOREFRONT_HEADER_TALKS)[number];
/** How the categories open on a computer: a list under their name, a panel across the page with columns and photos, or "All categories" at the side. */
export const STOREFRONT_HEADER_MENUS = ["list", "panel", "side"] as const;
/** The phone's menu: rows of words, large words without lines, or pictures. */
export const STOREFRONT_PHONE_MENUS = ["words", "large", "pictures"] as const;
const talk = {
  settings: {
    talk: z.enum(STOREFRONT_HEADER_TALKS),
    /** Clear over the first photo of a page that begins with one, solid from the first scroll on. */
    over: z.boolean(),
    menu: z.enum(STOREFRONT_HEADER_MENUS),
    phoneMenu: z.enum(STOREFRONT_PHONE_MENUS),
  },
  defaults: { talk: "none" as const, over: false, menu: "panel" as const, phoneMenu: "words" as const },
};

/** Four headers. The colours are the theme's one header tone. */
export const STOREFRONT_HEADER_VARIANTS = {
  // The logo first, the names beside it, then what one does.
  "inline-nav": variant({ ...talk, renders: "classic" }),
  // A search field always open, on a phone in a row of its own that stays; the names in a row below.
  "search-first": variant({ ...talk, renders: "marketplace" }),
  // The logo in the middle, the names to its left.
  "centered-logo": variant({ ...talk, renders: "centered" }),
  // The logo in the middle of the first row, the names in the middle of a second.
  "two-rows": variant({ ...talk, renders: "stacked" }),
};

/**
 * The bottom bar's store destinations: each a page the store knows and keeps
 * (the cart tab's live count included). A theme picks 3 to 5 tabs from these
 * and its own link tabs, in order.
 */
export const STOREFRONT_MOBILE_TABS = ["home", "categories", "offers", "search", "compare", "cart", "account"] as const;
export type StorefrontMobileTab = (typeof STOREFRONT_MOBILE_TABS)[number];

export const STOREFRONT_MOBILE_TAB_LIMITS = { min: 3, max: 5, label: 24 } as const;
/** A label's stored length bound, in UTF-16 units (the visible bound is `label` characters, counted as a reader sees them). */
const MOBILE_TAB_LABEL_UNITS = STOREFRONT_MOBILE_TAB_LIMITS.label * 4;

/** Why a theme's tab list is refused (`params.reason` of the issue). */
export const STOREFRONT_MOBILE_TAB_REFUSALS = {
  repeated: "tab_repeated",
  external: "tab_link_external",
  label: "tab_label",
} as const;

/** A tab's icon: the store's, the merchant's own picture, or a file the theme's app ships in `public/` (drawn only while that app is active). */
const mobileTabIconSchema = z.discriminatedUnion("source", [
  STOREFRONT_ICON_SOURCES.store,
  z.object({
    source: z.literal("app"),
    app: z.string().regex(PLUGIN_ID_PATTERN),
    file: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._/-]{0,200}$/).refine((file) => !file.split("/").includes(".."), "A file inside public/."),
  }).strict(),
  STOREFRONT_ICON_SOURCES.image,
]);

/** Zero-width, soft hyphen and bidi controls: they draw nothing, so they never make a label. */
const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** A label's characters as a reader counts them (a Bangla conjunct is one), invisible ones left out. */
export function storefrontMobileTabLabelLength(label: string): number {
  return [...graphemes.segment(label.replace(INVISIBLE, "").trim())].length;
}

/** A link tab: the theme's words (translated like every theme word, the translation held to the same bound), an icon and a page of this store. */
const mobileLinkTabSchema = z.object({
  kind: z.literal("link"),
  label: z.string().trim().max(MOBILE_TAB_LABEL_UNITS).refine((label) => {
    const length = storefrontMobileTabLabelLength(label);
    return length >= 1 && length <= STOREFRONT_MOBILE_TAB_LIMITS.label;
  }, { message: `A tab's name is 1 to ${STOREFRONT_MOBILE_TAB_LIMITS.label} characters.`, params: { reason: STOREFRONT_MOBILE_TAB_REFUSALS.label } }),
  icon: mobileTabIconSchema,
  href: storefrontStorePathSchema(STOREFRONT_MOBILE_TAB_REFUSALS.external),
}).strict();

const destinationTab = <Kind extends StorefrontMobileTab>(kind: Kind) => z.object({ kind: z.literal(kind) }).strict();

/** One tab: a store destination (its page, words and icon are the store's), or a link tab. */
export const storefrontMobileTabSchema = z.discriminatedUnion("kind", [
  destinationTab("home"),
  destinationTab("categories"),
  destinationTab("offers"),
  destinationTab("search"),
  destinationTab("compare"),
  destinationTab("cart"),
  destinationTab("account"),
  mobileLinkTabSchema,
]);
export type StorefrontMobileTabValue = z.infer<typeof storefrontMobileTabSchema>;

/** Each store destination's own page, so a link tab to it repeats it. */
const DESTINATION_PATHS: Record<StorefrontMobileTab, string> = {
  home: "/",
  categories: "/categories",
  offers: "/search?hasdiscount=true",
  search: "/search",
  compare: "/compare",
  cart: "/cart",
  account: "/account",
};
/** The page a tab opens, as one key: case folded, no trailing slash. */
const tabPage = (tab: StorefrontMobileTabValue): string => {
  const path = (tab.kind === "link" ? tab.href : DESTINATION_PATHS[tab.kind]).toLowerCase();
  return path.length > 1 ? path.replace(/\/+(?=$|\?)/, "") : path;
};

const mobileTabsSchema = z.array(storefrontMobileTabSchema).min(STOREFRONT_MOBILE_TAB_LIMITS.min).max(STOREFRONT_MOBILE_TAB_LIMITS.max)
  .superRefine((tabs, context) => {
    const seen = new Set<string>();
    tabs.forEach((tab, index) => {
      const key = tabPage(tab);
      if (seen.has(key)) {
        context.addIssue({ code: "custom", path: [index], message: "Each tab opens its own page: this one is already a tab.", params: { reason: STOREFRONT_MOBILE_TAB_REFUSALS.repeated } });
      }
      seen.add(key);
    });
  });

/** The bar as it starts: what a buyer who comes every week goes back to. */
export const STOREFRONT_MOBILE_DEFAULT_TABS: readonly StorefrontMobileTabValue[] = [{ kind: "home" }, { kind: "categories" }, { kind: "offers" }, { kind: "cart" }];

export const STOREFRONT_MOBILE_NAV_VARIANTS = {
  // The menu sheet alone.
  menu: variant({ renders: "drawer" }),
  // The sheet, and a bar of three to five tabs under the thumb; what a tab leads to leaves the header.
  "bottom-tabs": variant({
    settings: { tabs: mobileTabsSchema },
    defaults: { tabs: STOREFRONT_MOBILE_DEFAULT_TABS.map((tab) => ({ ...tab })) },
    renders: "tabs",
  }),
};

/** One card per store: listing, rows of goods, related and search share it (mix rule 2). */
export const STOREFRONT_CARD_VARIANTS = {
  standard: variant({
    settings: {
      shape: z.enum(STOREFRONT_CARD_SHAPES), words: z.enum(STOREFRONT_CARD_WORDS), line: z.enum(STOREFRONT_CARD_LINES),
      price: z.enum(STOREFRONT_CARD_PRICES), button: z.enum(STOREFRONT_CARD_BUTTONS),
    },
    defaults: { shape: "plain", words: "start", line: "none", price: "quiet", button: "none" },
    renders: (settings): StorefrontCardRenderer => ({ ...settings }),
  }),
};

/**
 * How a listing shows its goods (category, search, collection and brand
 * share it; mix rule 7).
 */
export const STOREFRONT_LISTING_VARIANTS = {
  // Goods told apart by sight: the theme's grid.
  pictures: variant({ renders: "pictures" }),
  // Goods told apart by facts: the photo beside the words, one a row.
  rows: variant({ renders: "rows" }),
  // A category of categories: its children as pictures, then a row of goods of each.
  overview: variant({ renders: "overview" }),
};

// ─── Listing filters ──────────────────────────────────────────────────────

/**
 * Where the filters stand on a computer: a column at the left of the goods,
 * behind one button in a drawer, or one row of buttons above them. A phone
 * has the same sheet either way. Which filters show, and in which order,
 * follows the goods (lib/catalog-filters.ts).
 */
export const STOREFRONT_LISTING_FILTERS = ["left", "drawer", "above"] as const;
/** The head of a listing: words, its photo behind them, or half photo and half words on a colour. */
export const STOREFRONT_LISTING_HEADS = ["words", "photo", "half"] as const;
/** The categories in this one: pills, small pictures, or words with a line. */
export const STOREFRONT_LISTING_GROUPS = ["pills", "pictures", "words"] as const;
/** The rest of a long list: a button, numbers, or by itself. */
export const STOREFRONT_LISTING_MORE = ["button", "numbers", "scroll"] as const;
export type StorefrontListingFilters = (typeof STOREFRONT_LISTING_FILTERS)[number];

/** Facet values sent in the HTML per facet; "See more" fetches the rest. */
export const STOREFRONT_FILTER_VALUES_IN_HTML = 10;
/** A shop, or a listing, with fewer goods than this shows no filters and no order to choose: they are read at a glance. */
export const STOREFRONT_FILTER_MIN_RESULTS = 12;

/**
 * One listing's filters: from STOREFRONT_FILTER_MIN_RESULTS goods on, with a
 * facet (or the price range) of two or more values, so a filter always
 * narrows; a buyer who already refined keeps them to undo it. The shop-wide
 * rule is the resolved listing's `filters.shown`. `facetValueCounts` has one
 * entry per facet, the price range counting 2 when its low and high differ.
 */
export function storefrontListingFiltersShown(listing: {
  total: number;
  refinementCount: number;
  facetValueCounts: readonly number[];
}): boolean {
  if (listing.refinementCount > 0) return true;
  return listing.total >= STOREFRONT_FILTER_MIN_RESULTS && listing.facetValueCounts.some((count) => count >= 2);
}

// ─── Navigation ───────────────────────────────────────────────────────────

/**
 * What the header's menus list: `auto`, the merchant's own links and then the
 * categories that hold goods, each once; `menu`, the merchant's header menu
 * alone; `none`, nothing (the whole shop is one page).
 */
export const storefrontNavigationSchema = z.object({ source: z.enum(STOREFRONT_NAVIGATION_SOURCES) }).strict();
export type StorefrontNavigation = z.infer<typeof storefrontNavigationSchema>;


/**
 * What stands below the buying part of the product page, in the merchant's
 * order, by its one name (the snake_case the storefront protocol uses: a skin
 * places `<ProductModule name="spec_table" />` with the same name). Every one
 * but the shelves is a row of one pattern: a heading that opens and closes. The
 * fit rule drops a module the store has no data for; the page then leaves out
 * one this product has no data for, so nothing renders an empty box. Each
 * module's data is already in the product page's batch (or, for
 * `recently_viewed`, in this browser):
 * - `description`: the description, open, and the merchant's own headings each
 *   as a row;
 * - `spec_table`: every specification, under its group;
 * - `content_blocks`: the product's content blocks;
 * - `policies`: delivery and returns, the store's published policy pages;
 * - `reviews`: with a published review only;
 * - `sections`: the place of the sections the merchant put after the product
 *   (`pages.templates.product`). Without it they stand at the page's end;
 * - `compare_similar`: recommended products of the same category, with a link
 *   into `/compare`;
 * - `related`, `recently_viewed`: shelves of products, after the last row.
 * The key facts and the warranty are part of the buying part, not modules.
 */
export const STOREFRONT_PRODUCT_MODULES = {
  description: { requires: [] },
  spec_table: { requires: [] },
  content_blocks: { requires: [has("hasContentBlocks")] },
  policies: { requires: [] },
  reviews: { requires: [] },
  sections: { requires: [] },
  compare_similar: { requires: [has("hasKeySpecs")] },
  related: { requires: [] },
  recently_viewed: { requires: [] },
} as const satisfies Record<string, { requires: readonly FitCondition[] }>;

/**
 * Content-block types the product page renders (outside the description
 * tabs). Core's store shape counts only these (`hasContentBlocks`), so the
 * `content_blocks` module fits exactly when a public product can show one.
 */
export const STOREFRONT_RENDERED_CONTENT_BLOCK_TYPES = ["rich-text", "feature-list", "faq", "video", "statement"] as const;

export const STOREFRONT_CART_AFTER = ["drawer", "note", "bar", "page"] as const;

/** The longest line about the shop in its footer. */
export const STOREFRONT_FOOTER_ABOUT_MAX_LENGTH = 1_000;

/** What the footer lies on: the page, the soft ground, the page's ink with light words, or the button's colour. Each is an AA pair. */
export const STOREFRONT_FOOTER_TONES = ["page", "light", "dark", "brand"] as const;
export type StorefrontFooterTone = (typeof STOREFRONT_FOOTER_TONES)[number];

/**
 * How to reach the shop, its links, the ways to pay, the law. Who the shop is
 * (name, phone, e-mail, address, profiles) is Settings -> Store, never here;
 * `about` is a plain line or two of its own.
 */
export const STOREFRONT_FOOTER_VARIANTS = {
  columns: variant({
    settings: { tone: z.enum(STOREFRONT_FOOTER_TONES), about: z.string().trim().max(STOREFRONT_FOOTER_ABOUT_MAX_LENGTH) },
    defaults: { tone: "light", about: "" },
    renders: "columns",
  }),
  // One block: how to reach the shop and the law, for a shop of a few pages.
  compact: variant({
    settings: { tone: z.enum(STOREFRONT_FOOTER_TONES), about: z.string().trim().max(STOREFRONT_FOOTER_ABOUT_MAX_LENGTH) },
    defaults: { tone: "light", about: "" },
    renders: "compact",
  }),
  // The sign-up first, then the links, and the shop's name across the page.
  large: variant({
    settings: { tone: z.enum(STOREFRONT_FOOTER_TONES), about: z.string().trim().max(STOREFRONT_FOOTER_ABOUT_MAX_LENGTH) },
    defaults: { tone: "dark", about: "" },
    renders: "large",
  }),
};

/**
 * Every single-variant block slot. The listing layout is a slot inside
 * its composite block.
 */
export const STOREFRONT_BLOCK_REGISTRY = {
  topBar: STOREFRONT_TOP_BAR_VARIANTS,
  header: STOREFRONT_HEADER_VARIANTS,
  mobileNav: STOREFRONT_MOBILE_NAV_VARIANTS,
  card: STOREFRONT_CARD_VARIANTS,
  listing: STOREFRONT_LISTING_VARIANTS,
  footer: STOREFRONT_FOOTER_VARIANTS,
};

type Registry = typeof STOREFRONT_BLOCK_REGISTRY;
export type StorefrontBlockSlot = keyof Registry;
export const STOREFRONT_BLOCK_SLOTS = Object.keys(STOREFRONT_BLOCK_REGISTRY) as StorefrontBlockSlot[];
export type StorefrontBlockVariant<Slot extends StorefrontBlockSlot> = keyof Registry[Slot] & string;

/** Variant ids of a slot, in registry order. */
export function storefrontBlockVariants<Slot extends StorefrontBlockSlot>(slot: Slot): StorefrontBlockVariant<Slot>[] {
  return Object.keys(STOREFRONT_BLOCK_REGISTRY[slot]) as StorefrontBlockVariant<Slot>[];
}

export function storefrontVariantSpec(slot: StorefrontBlockSlot, id: string): StorefrontVariantSpec {
  return (STOREFRONT_BLOCK_REGISTRY[slot] as Record<string, StorefrontVariantSpec>)[id]!;
}

// ─── Schemas ──────────────────────────────────────────────────────────────

type BlockValue<Variants> = {
  [Id in keyof Variants & string]: Variants[Id] extends { settings: infer Settings extends z.ZodType }
    ? { variant: Id; settings: z.infer<Settings>; bindings?: StorefrontSettingBindings }
    : never;
}[keyof Variants & string];

/** `{ variant, settings }` with the settings schema of that variant. */
function blockSchema<Variants extends Record<string, { settings: z.ZodType }>, Extra extends z.ZodRawShape = Record<never, never>>(variants: Variants, bindings: typeof storefrontSettingBindingsSchema, extra?: Extra) {
  const options = Object.entries(variants).map(([id, spec]) =>
    z.object({ variant: z.literal(id), settings: spec.settings, bindings: bindings.optional(), ...extra }).strict());
  return z.discriminatedUnion("variant", options as [typeof options[number], ...typeof options]) as unknown as z.ZodType<
    BlockValue<Variants> & (keyof Extra extends never ? unknown : z.infer<z.ZodObject<Extra>>)
  >;
}

const uniqueList = <Item extends string>(values: readonly [Item, ...Item[]], max: number, what: string) =>
  z.array(z.enum(values)).max(max).refine((items) => new Set(items).size === items.length, `Each ${what} appears once.`);

const moduleIds = Object.keys(STOREFRONT_PRODUCT_MODULES) as [keyof typeof STOREFRONT_PRODUCT_MODULES, ...(keyof typeof STOREFRONT_PRODUCT_MODULES)[]];

export type StorefrontProductModule = keyof typeof STOREFRONT_PRODUCT_MODULES;

/** The API supplies the named bindings and app value schemas so every block refers to one component of each. */
export const storefrontThemeBlocksSchemaOf = (
  bindings: typeof storefrontSettingBindingsSchema = storefrontSettingBindingsSchema,
  values: typeof storefrontAppValuesSchema = storefrontAppValuesSchema,
  icons: typeof storefrontFactIconsSchema = storefrontFactIconsSchema,
) => z.object({
  topBar: blockSchema(STOREFRONT_TOP_BAR_VARIANTS, bindings),
  header: blockSchema(STOREFRONT_HEADER_VARIANTS, bindings),
  navigation: storefrontNavigationSchema,
  mobileNav: blockSchema(STOREFRONT_MOBILE_NAV_VARIANTS, bindings),
  card: blockSchema(STOREFRONT_CARD_VARIANTS, bindings, {
    fields: z.array(z.string().refine((value) => {
      const separator = value.lastIndexOf(".");
      return isCustomFieldNamespace(value.slice(0, separator)) && isCustomFieldKey(value.slice(separator + 1));
    }, "Use a custom-field namespace and key.")).max(3).refine((fields) => new Set(fields).size === fields.length, "Each card field appears once.").optional(),
  }),
  listing: z.object({
    layout: blockSchema(STOREFRONT_LISTING_VARIANTS, bindings),
    filters: z.enum(STOREFRONT_LISTING_FILTERS),
    head: z.enum(STOREFRONT_LISTING_HEADS),
    groups: z.enum(STOREFRONT_LISTING_GROUPS),
    more: z.enum(STOREFRONT_LISTING_MORE),
    /** The categories' own pictures wherever the shop shows them: at the head of their page, as small pictures, in the menu. Absent: each place's own way. */
    photos: storefrontPictureFitSchema.optional(),
  }).strict(),
  product: z.object({
    photos: z.enum(STOREFRONT_PRODUCT_PHOTOS),
    width: z.enum(STOREFRONT_PRODUCT_WIDTHS),
    phonePhotos: z.enum(STOREFRONT_PRODUCT_PHONE_PHOTOS),
    optionWords: z.enum(STOREFRONT_OPTION_WORDS),
    optionColours: z.enum(STOREFRONT_OPTION_COLOURS),
    facts: z.enum(STOREFRONT_PRODUCT_FACTS),
    details: z.enum(STOREFRONT_PRODUCT_DETAILS),
    detailsAt: z.enum(STOREFRONT_PRODUCT_DETAILS_AT),
    buttons: z.enum(STOREFRONT_PRODUCT_BUTTONS),
    /** The one button is Buy now. */
    buyNow: z.boolean(),
    amount: z.enum(STOREFRONT_PRODUCT_AMOUNTS),
    sum: z.boolean(),
    bar: z.enum(STOREFRONT_PRODUCT_BARS),
    /** The "EMI from X a month" line under the buttons, for a product with a quote. */
    emi: z.boolean(),
    /** The store's WhatsApp and phone number under the buttons. */
    whatsapp: z.boolean(),
    below: uniqueList(moduleIds, moduleIds.length, "module"),
    /**
     * Installed apps' product blocks (apps.ts), in the merchant's order;
     * each renders in the buy box or after the modules, as its app declares.
     * Absent means none.
     */
    apps: storefrontProductAppBlocksSchemaOf(values, bindings).optional(),
  }).strict(),
  footer: blockSchema(STOREFRONT_FOOTER_VARIANTS, bindings),
  /** What happens after "Add to cart": the drawer opens, a small note says it, the note and on phones a bar with the total that stays, or the cart page comes. */
  cart: z.object({ after: z.enum(STOREFRONT_CART_AFTER) }).strict(),
  /** The icons of what the store says of itself (delivery, pickup, cash on delivery, returns), in a strip of facts and under the buy buttons alike; one not named is the store's. */
  facts: icons.optional(),
  /** How a content page and a blog post set the merchant's words (content-blocks.ts). */
  page: storefrontPageBlockSchema.default(() => ({ ...STOREFRONT_PAGE_BLOCK_DEFAULT })),
  post: storefrontPostBlockSchema.default(() => ({ ...STOREFRONT_POST_BLOCK_DEFAULT })),
  /**
   * The buyer's private pages not yet drawn from named parts (private-pages.ts):
   * closed choices core draws with, never a part an app draws. What a buyer
   * must see and do there stays. The cart page and drawer: `privatePages`.
   */
  checkout: storefrontCheckoutBlockSchema,
  receipt: storefrontReceiptBlockSchema,
  account: storefrontAccountBlockSchema,
}).strict();

export const storefrontThemeBlocksSchema = storefrontThemeBlocksSchemaOf();

export type StorefrontThemeBlocks = z.infer<typeof storefrontThemeBlocksSchema>;

/** The block value of a slot, wherever it sits in the document. */
export function storefrontBlockValue(
  blocks: StorefrontThemeBlocks,
  slot: StorefrontBlockSlot,
): { variant: string; settings: Record<string, unknown>; bindings?: StorefrontSettingBindings } {
  if (slot === "listing") return blocks.listing.layout;
  return blocks[slot];
}

/** A slot's variant with its default settings. */
export function storefrontBlockDefault(slot: StorefrontBlockSlot, id: string): { variant: string; settings: Record<string, unknown> } {
  return { variant: id, settings: structuredClone(storefrontVariantSpec(slot, id).defaults) as Record<string, unknown> };
}

/**
 * A slot switched to another variant, keeping every setting the new variant
 * also declares with a value it accepts (the announcement's words and link,
 * the footer's words), so changing a bar or a footer, or a fallback the
 * resolver picks, never drops what the merchant wrote. The rest are the new
 * variant's defaults.
 */
export function storefrontBlockSwitch(
  slot: StorefrontBlockSlot,
  from: { variant: string; settings: Record<string, unknown> },
  id: string,
): { variant: string; settings: Record<string, unknown> } {
  const next = storefrontBlockDefault(slot, id);
  const spec = storefrontVariantSpec(slot, id);
  for (const key of Object.keys(next.settings)) {
    if (!(key in from.settings)) continue;
    const candidate = { ...next.settings, [key]: structuredClone(from.settings[key]) };
    if (spec.settings.safeParse(candidate).success) next.settings = candidate;
  }
  return next;
}
