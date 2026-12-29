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
import { PLUGIN_ID_PATTERN } from "../plugins/ids";
import { storefrontSettingBindingsSchema, type StorefrontSettingBindings } from "./bindings";
import { STOREFRONT_PAGE_BLOCK_DEFAULT, STOREFRONT_POST_BLOCK_DEFAULT, storefrontPageBlockSchema, storefrontPostBlockSchema } from "./content-blocks";
import { STOREFRONT_FEW_FACTS_MAX, storefrontLayoutChoiceSchema } from "./layout-ids";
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
export const STOREFRONT_HEADER_RENDERERS = ["classic", "centered", "marketplace"] as const;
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
 * The round button on a card's photo: none (the card is one link), or `add`:
 * a press puts one into the cart and the button then holds the number that
 * lies there; pressed again it opens in its place into - 1 +.
 */
export const STOREFRONT_CARD_ACTIONS = ["none", "add"] as const;
export type StorefrontCardAction = (typeof STOREFRONT_CARD_ACTIONS)[number];

/** A buy-box type size in CSS px at 1440 wide (desktop) and 390 wide (phone). */
export interface StorefrontCardTypeSize {
  desktop: number;
  phone: number;
}
export type StorefrontCardWeight = 400 | 500 | 600 | 700;

/** The one product card (ProductCard.astro): everything else about it is the theme's grid (tokens.ts) and the one scale of type. */
export interface StorefrontCardRenderer {
  line: StorefrontCardLine;
  action: StorefrontCardAction;
}

/**
 * The product page's photos. `beside`: one stage and a thumbnail rail
 * (beside it or below it), the details in the next column. `stacked`
 * (Dawn): every photo full width in one column beside a sticky 345px info
 * column. `grid` (Target): the photos two across beside the info column.
 * On phones `stacked` and `grid` are one swipeable row with an n/N counter;
 * `beside` keeps the stage with a strip under it.
 */
export interface StorefrontGalleryRenderer {
  gallery: "beside" | "stacked" | "grid";
  thumbnails: "beside" | "below";
  /** Keep a narrow thumbnail rail beside the stage on phones. */
  phoneSideThumbnails?: boolean;
  /** The stage photo box, width / height: 1 square, 0.8 the 4:5 portrait. */
  stageRatio: number;
  /** Computer thumbnail edge in px; null keeps classic's 80/100px rail. */
  thumbnailSize: number | null;
}

/**
 * A buy box's arrangement. Its type, button height and shape come from the
 * theme's tokens, never from the box: only how the parts sit differs.
 */
export interface StorefrontBuyBoxLook {
  /** The buttons side by side or one over the other (full width on phones). */
  cta: { layout: "row" | "stack" };
  /** Key features under the title, or none (they show once, below). */
  features: "list" | "none";
  /** The description tabs sit in the buy box, or the modules below the fold carry the description. */
  details: "buy-box" | "below";
}

export interface StorefrontBuyBoxRenderer {
  look: StorefrontBuyBoxLook;
  /** The "EMI from X/month" line under the price (when the product has a quote). */
  emi: boolean;
  /** Call and WhatsApp links under the buttons (when the store has a number). */
  whatsapp: boolean;
}

// ─── Registries ───────────────────────────────────────────────────────────

/** The longest announcement a top bar carries (one line on a phone at 14px is about 45 characters). */
export const STOREFRONT_ANNOUNCEMENT_MAX_LENGTH = 160;

/**
 * The line above the header: an offer or a warning for everybody, its words
 * and an optional link (a navigation-safe href). Without words there is none.
 */
export const STOREFRONT_TOP_BAR_VARIANTS = {
  announcement: variant({
    settings: { text: z.string().trim().max(STOREFRONT_ANNOUNCEMENT_MAX_LENGTH), link: storefrontLinkSchema.nullable() },
    defaults: { text: "", link: null },
    contrastPairs: [["accent-foreground", "accent"]],
    renders: true,
  }),
};

/**
 * How a buyer talks to the shop from its header, where a sale is made by
 * talk: `ask`, one button (WhatsApp, else a call); `call`, the number.
 */
export const STOREFRONT_HEADER_TALKS = ["none", "ask", "call"] as const;
export type StorefrontHeaderTalk = (typeof STOREFRONT_HEADER_TALKS)[number];
const talk = { settings: { talk: z.enum(STOREFRONT_HEADER_TALKS) }, defaults: { talk: "none" as const } };

/**
 * Three headers. How the categories are browsed is no choice: it follows
 * their number and depth (components/header/header-model.ts). The colours are
 * the theme's one header tone.
 */
export const STOREFRONT_HEADER_VARIANTS = {
  // The logo first, the names beside it, then what one does.
  "inline-nav": variant({ ...talk, renders: "classic" }),
  // A search field always open, on a phone in a row of its own that stays; the names in a row below.
  "search-first": variant({ ...talk, contrastPairs: [["foreground", "muted"]], renders: "marketplace" }),
  // The logo in the middle, the names to its left.
  "centered-logo": variant({ ...talk, renders: "centered" }),
};

/**
 * The bottom bar's store destinations: each a page the store knows and keeps
 * (the cart tab's live count included). A theme picks 3 to 5 tabs from these
 * and its own link tabs, in order.
 */
export const STOREFRONT_MOBILE_TABS = ["home", "categories", "offers", "search", "compare", "cart", "account"] as const;
export type StorefrontMobileTab = (typeof STOREFRONT_MOBILE_TABS)[number];

/** The store's tab icons: one per destination, and a few for link tabs. */
export const STOREFRONT_MOBILE_TAB_ICONS = [...STOREFRONT_MOBILE_TABS, "link", "page", "news", "support", "gift", "heart", "star", "chat", "bolt"] as const;

export const STOREFRONT_MOBILE_TAB_LIMITS = { min: 3, max: 5, label: 24 } as const;
/** A label's stored length bound, in UTF-16 units (the visible bound is `label` characters, counted as a reader sees them). */
const MOBILE_TAB_LABEL_UNITS = STOREFRONT_MOBILE_TAB_LIMITS.label * 4;

/** Why a theme's tab list is refused (`params.reason` of the issue). */
export const STOREFRONT_MOBILE_TAB_REFUSALS = {
  repeated: "tab_repeated",
  external: "tab_link_external",
  label: "tab_label",
} as const;

/** A tab's icon: the store's, or a file the theme's app ships in `public/` (drawn only while that app is active). */
const mobileTabIconSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("store"), name: z.enum(STOREFRONT_MOBILE_TAB_ICONS) }).strict(),
  z.object({
    source: z.literal("app"),
    app: z.string().regex(PLUGIN_ID_PATTERN),
    file: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._/-]{0,200}$/).refine((file) => !file.split("/").includes(".."), "A file inside public/."),
  }).strict(),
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
    settings: { line: z.enum(STOREFRONT_CARD_LINES), action: z.enum(STOREFRONT_CARD_ACTIONS) },
    defaults: { line: "none", action: "none" },
    renders: (settings): StorefrontCardRenderer => ({ line: settings.line, action: settings.action }),
  }),
};

/**
 * How a listing shows its goods (category, search, collection and brand
 * share it; mix rule 7).
 */
export const STOREFRONT_LISTING_VARIANTS = {
  // Rows where most of the goods here have three key facts, else pictures; the buyer may switch.
  auto: variant({ renders: "auto" }),
  // Goods told apart by sight: the theme's grid.
  pictures: variant({ renders: "pictures" }),
  // Goods told apart by facts: the photo beside the words, one a row.
  rows: variant({ renders: "rows" }),
  // A category of categories: its children as pictures, then a row of goods of each.
  overview: variant({ renders: "overview" }),
  // The whole shop on one page, in its groups.
  "one-page": variant({ renders: "one-page" }),
};

// ─── Listing filters ──────────────────────────────────────────────────────

/**
 * Where the filters stand on a computer: a column at the left of the goods, or
 * one row of buttons above them. A phone has the same sheet either way. Which
 * filters show, and in which order, follows the goods (lib/catalog-filters.ts).
 */
export const STOREFRONT_LISTING_FILTERS = ["left", "above"] as const;
export type StorefrontListingFilters = (typeof STOREFRONT_LISTING_FILTERS)[number];
/** The filter groups a buyer finds first, wherever the goods have them; the rest follow by how many goods they tell apart. */
export const STOREFRONT_FILTERS_FIRST = ["price", "size", "colour", "brand", "rating"] as const;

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

const gallery = (spec: StorefrontGalleryRenderer) => variant({ renders: spec });

export const STOREFRONT_GALLERY_VARIANTS = {
  // Today's product page (owner-protected): thumbnails beside the photo.
  classic: gallery({ gallery: "beside", thumbnails: "beside", stageRatio: 1, thumbnailSize: null }),
  // Star Tech / Apple Gadgets: a square stage over an 88px strip.
  "thumbs-below": gallery({ gallery: "beside", thumbnails: "below", stageRatio: 1, thumbnailSize: 88 }),
  // Amazon on computers; merchants may also keep the rail beside phone photos.
  "thumbs-left": variant({
    settings: { phoneSideThumbnails: z.boolean().optional() },
    defaults: { phoneSideThumbnails: false },
    renders: (settings) => ({ gallery: "beside", thumbnails: "beside", stageRatio: 1, thumbnailSize: 48, phoneSideThumbnails: settings.phoneSideThumbnails }),
  }),
  // Dawn "stacked": every photo full width beside a sticky info column.
  stacked: gallery({ gallery: "stacked", thumbnails: "below", stageRatio: 1, thumbnailSize: null }),
  // Aarong: a tall 4:5 stage over the strip.
  portrait: gallery({ gallery: "beside", thumbnails: "below", stageRatio: 0.8, thumbnailSize: 88 }),
  // Target: the photos two across beside the info column.
  "image-grid": gallery({ gallery: "grid", thumbnails: "below", stageRatio: 1, thumbnailSize: null }),
};

export const STOREFRONT_BUY_BOX_VARIANTS = {
  // The product page (owner-protected): its parts in the order buyers read them.
  classic: variant({
    settings: {
      cta: z.enum(["row", "stack"]),
      features: z.boolean(),
      details: z.enum(["buy-box", "below"]),
      emi: z.boolean(),
      whatsapp: z.boolean(),
    },
    defaults: { cta: "row", features: false, details: "buy-box", emi: false, whatsapp: false },
    renders: (settings) => ({
      look: { cta: { layout: settings.cta }, features: settings.features ? "list" : "none", details: settings.details },
      emi: settings.emi,
      whatsapp: settings.whatsapp,
    } satisfies StorefrontBuyBoxRenderer),
  }),
};

/**
 * Modules below the product fold, in page order, by their one name (the
 * snake_case the storefront protocol uses: a skin places
 * `<ProductModule name="spec_table" />` with the same name). The fit rule
 * drops a module the store has no data for; the product page then leaves
 * out a module this product has no data for, so nothing renders an empty
 * box. `reviews` needs no published review: its zero state carries "Write a
 * review", so a store's first review can be written. `spec_table` needs no
 * key spec: any attribute value is a specification row. Each module's data
 * is already in the product page's batch (or, for `recently_viewed`, in
 * this browser):
 * - `compare_similar`: recommended products of the same category, beside
 *   this one, with a link into `/compare` (key specs side by side);
 * - `policies`: the store's published policy pages;
 * - `recently_viewed`: this browser's list (nothing without JavaScript).
 * The warranty is part of the buy box, not a module. Customer questions wait
 * for a question model and are not a module yet.
 */
export const STOREFRONT_PRODUCT_MODULES = {
  key_attributes: { requires: [has("hasKeySpecs")] },
  about_bullets: { requires: [] },
  spec_table: { requires: [] },
  description: { requires: [] },
  content_blocks: { requires: [has("hasContentBlocks")] },
  compare_similar: { requires: [has("hasKeySpecs")] },
  reviews: { requires: [] },
  policies: { requires: [] },
  related: { requires: [] },
  recently_viewed: { requires: [] },
} as const satisfies Record<string, { requires: readonly FitCondition[] }>;

/**
 * Content-block types the product page renders (outside the description
 * tabs). Core's store shape counts only these (`hasContentBlocks`), so the
 * `content_blocks` module fits exactly when a public product can show one.
 */
export const STOREFRONT_RENDERED_CONTENT_BLOCK_TYPES = ["rich-text", "feature-list", "faq", "video", "statement"] as const;

/**
 * What stays in view on the product page once the buy buttons scroll away:
 * on phones the buy bar (the price and Add to cart at the bottom), on
 * computers the product bar (its name, price and Add to cart under the
 * header). Stacked and image-grid galleries keep their details column sticky
 * whatever this says (that is their layout).
 */
export const STOREFRONT_PRODUCT_STICKY = {
  phone: ["none", "buy-bar"],
  desktop: ["none", "product-bar"],
} as const;

/** The longest line about the shop in its footer. */
export const STOREFRONT_FOOTER_ABOUT_MAX_LENGTH = 1_000;

/** What the footer lies on: the panel, or the page's ink with light words. Each is an AA pair. */
export const STOREFRONT_FOOTER_TONES = ["light", "dark"] as const;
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
    contrastPairs: [["foreground", "muted"], ["background", "foreground"]],
    renders: "columns",
  }),
  // One block: how to reach the shop and the law, for a shop of a few pages.
  compact: variant({
    settings: { tone: z.enum(STOREFRONT_FOOTER_TONES), about: z.string().trim().max(STOREFRONT_FOOTER_ABOUT_MAX_LENGTH) },
    defaults: { tone: "light", about: "" },
    contrastPairs: [["foreground", "muted"], ["background", "foreground"]],
    renders: "compact",
  }),
};

/**
 * Every single-variant block slot. The listing layout and the product
 * gallery and buy box are slots inside their composite blocks.
 */
export const STOREFRONT_BLOCK_REGISTRY = {
  topBar: STOREFRONT_TOP_BAR_VARIANTS,
  header: STOREFRONT_HEADER_VARIANTS,
  mobileNav: STOREFRONT_MOBILE_NAV_VARIANTS,
  card: STOREFRONT_CARD_VARIANTS,
  listing: STOREFRONT_LISTING_VARIANTS,
  gallery: STOREFRONT_GALLERY_VARIANTS,
  buyBox: STOREFRONT_BUY_BOX_VARIANTS,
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
  }).strict(),
  product: z.object({
    gallery: blockSchema(STOREFRONT_GALLERY_VARIANTS, bindings),
    buyBox: blockSchema(STOREFRONT_BUY_BOX_VARIANTS, bindings),
    below: uniqueList(moduleIds, moduleIds.length, "module"),
    /**
     * Installed apps' product blocks (apps.ts), in the merchant's order;
     * each renders in the buy box or after the modules, as its app declares.
     * Absent means none.
     */
    apps: storefrontProductAppBlocksSchemaOf(values, bindings).optional(),
    sticky: z.object({
      phone: z.enum(STOREFRONT_PRODUCT_STICKY.phone),
      desktop: z.enum(STOREFRONT_PRODUCT_STICKY.desktop),
    }).strict(),
    /**
     * A product with fewer than `below` facts to show draws in another layout
     * (`use`, layouts.ts), so a page made for facts never stands half empty.
     */
    fewFacts: z.object({
      below: z.number().int().min(1).max(STOREFRONT_FEW_FACTS_MAX),
      use: storefrontLayoutChoiceSchema,
    }).strict().optional(),
  }).strict(),
  footer: blockSchema(STOREFRONT_FOOTER_VARIANTS, bindings),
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
  if (slot === "gallery") return blocks.product.gallery;
  if (slot === "buyBox") return blocks.product.buyBox;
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
