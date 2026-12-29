/**
 * Setting combinations for the storefront audit (docs/STOREFRONT-QUALITY.md):
 * every pair of choices that can stand on one screen, in few pages. One
 * setting at a time (entries.ts) never shows a long Bangla name under a
 * pill button in a dense grid; pairs do, at a cost that stays small.
 *
 * A factor is one choice (a token, a block setting, the page, the language,
 * the width, a state of the page) with its levels and where it is on screen
 * (`shows`). `combinations(seed)` is a covering array: rows, each one page,
 * so that every pair of levels that can stand together is in one. It is
 * greedy, so the first rows cover the most: a quick run takes a prefix. The
 * same seed gives the same rows (covering.ts).
 *
 * Token and block factors are read from the theme's own schemas, so a new
 * option is covered with no change here.
 */
import {
  PRIVATE_CART_PRESETS,
  privateCartPresetArrangement,
  STOREFRONT_ACCOUNT_NAVIGATION_STYLES,
  STOREFRONT_BLOCK_REGISTRY,
  STOREFRONT_LISTING_TOOLBAR,
  STOREFRONT_PAYMENT_CHOICE_STYLES,
  STOREFRONT_PRIVATE_SUMMARY_PLACEMENTS,
  STOREFRONT_PRODUCT_MODULES,
  STOREFRONT_RECEIPT_LAYOUTS,
  STOREFRONT_THEME_PALETTES,
  STOREFRONT_THEME_PALETTE_KEYS,
  storefrontBlockDefault,
  storefrontBrandPalette,
  storefrontDarkPalette,
  storefrontNavigationSchema,
  storefrontThemeBlocksSchema,
  storefrontThemeDocumentSchema,
  storefrontThemeTokensSchema,
  storefrontVariantSpec,
  type StorefrontBlockSlot,
  type StorefrontSection,
  type StorefrontSectionType,
  type StorefrontThemeDocument,
  type StorefrontThemePaletteKey,
} from "@scalius/shared/storefront-theme";
import { coveringArray, type CombinationRow, type CombinationSet, type Factor } from "./covering";
import { GOOD_FACTORS, goodFactorShows, goodIndex } from "./goods";
import { ARABIC_TEXT, BANGLA_LONG, type ProductScenario } from "./fixtures";
import {
  baseTheme, contentSection, recentStorage, sectionVariants, WHOLE_PAGE, withBlock,
  type GalleryEntry, type GalleryPage, type GalleryScenario,
} from "./entries";
import { NOOR_EXTENSION, NOOR_ID, noorLandingSections, noorTheme } from "./noor";
import { COMPARED, GIFT_CARDS, JOURNALS, OFFERS, PAYMENTS } from "./pages";
import { settingChoices, settingWith, type SettingsSchema } from "./variants";

const COMBINATION_WIDTHS = [320, 360, 390, 768, 1024, 1280, 1440] as const;
type Look = "store" | "noor";

/** What decides whether a factor is on screen: every row picks these three first. */
interface Place { page: GalleryPage; look: Look; width: number }
type PlacedFactor = Factor<Place>;

const PAGES = ["home", "category", "search", "product", "cart", "page", "landing", "compare", "journal", "article", "gift-card", "pay", "sample-checkout", "sample-receipt", "sample-account", "account-order"] as const satisfies readonly GalleryPage[];
/** Pages where the chosen header, cards and footer of a theme draw (the buyer's own pages have the store's). The comparison, the journal and the gift card stand under the same ones as `page`: drawn there in every variant, here in the theme's. */
const PUBLIC: readonly GalleryPage[] = ["home", "category", "search", "product", "page", "landing"];
const CARDS: readonly GalleryPage[] = ["home", "category", "search", "product"];
const LISTINGS: readonly GalleryPage[] = ["category", "search"];

/** Brands a merchant may type: each edge of the cube, and the ones shops really have. */
const COMBINATION_BRANDS = {
  yellow: "#ffde21", neon: "#39ff14", pastel: "#f7c6d0", red: "#e2001a", navy: "#0a1a4f", orange: "#ff6a00", sky: "#4fb3ff", grey: "#8a8a8a",
} as const;

/** Homepages of three or four sections, so every section type meets every token. */
const HOMES: Record<string, StorefrontSectionType[]> = {
  shelf: ["hero", "category_tiles", "product_rail", "usp_strip"],
  offers: ["banner", "deal_block", "product_tabs", "brand_wall"],
  story: ["lookbook", "editorial", "product_grid", "newsletter"],
  help: ["shop_by", "faq", "utility_cards", "video"],
  depth: ["collections", "banner_mosaic", "seo_text", "endless_grid"],
  memory: ["recently_viewed", "specifications", "objects", "product_rail"],
};

const NOOR_HOMES: Record<string, Array<[StorefrontSectionType, string]>> = {
  shelf: [["hero", "noor_hero"], ["category_tiles", "noor_tiles_categories"], ["product_rail", "noor_products_rail"], ["usp_strip", "noor_promises"]],
  offers: [["banner_mosaic", "noor_promo_tiles"], ["deal_block", "noor_sale"], ["product_tabs", "noor_products_tabs"]],
  story: [["lookbook", "noor_look"], ["editorial", "noor_story"], ["product_grid", "noor_products_grid"], ["newsletter", "noor_signup"]],
  help: [["shop_by", "noor_tiles_cards"], ["faq", "noor_faq"], ["seo_text", "noor_text"]],
};

/** Page states the audit reaches with real input (scripts/storefront-quality/states.mjs), and where each exists. */
const STATES: Record<string, (place: Place) => boolean> = {
  top: () => true,
  scrolled: () => true,
  end: () => true,
  focus: () => true,
  menu: ({ page, width }) => PUBLIC.includes(page) && page !== "landing" && width < 1024,
  search: ({ page }) => PUBLIC.includes(page) && page !== "landing",
  drawer: ({ page }) => ["home", "category", "product"].includes(page),
  filters: ({ page }) => LISTINGS.includes(page),
  options: ({ page }) => page === "product",
  added: ({ page }) => page === "product",
  errors: ({ page }) => page === "cart",
  loading: ({ page }) => page === "cart",
  returned: ({ page }) => page === "cart",
  // A browser that runs no script: the cart says so and leads on.
  scriptless: ({ page }) => page === "cart",
  // On paper, which is never as narrow as a phone: an order a buyer keeps.
  print: ({ page, width }) => width >= 768 && (page === "sample-receipt" || page === "account-order"),
};

const PRODUCTS = ["fashion", "electronics", "sold-out", "no-image", "simple", "one-image", "long-words", "huge-price", "odd-photos"] as const satisfies readonly ProductScenario[];
const CARTS = ["empty", "one", "three", "ten", "sold-out"] as const;

/** The closed settings of one app skin of Noor, as factors on its pages. */
function noorSkinFactors(): PlacedFactor[] {
  const places: Record<string, readonly GalleryPage[]> = { noor_header: PUBLIC, noor_footer: PUBLIC, noor_card: CARDS, noor_product: ["product"], noor_hero: ["home"] };
  return NOOR_EXTENSION.skins.flatMap(({ id, settings }) => (places[id] ? settings.flatMap((setting) => {
    const levels = setting.type === "boolean" ? ["true", "false"]
      : setting.type === "select" ? (setting as { options: ReadonlyArray<{ value: string }> }).options.map((option) => option.value) : [];
    if (levels.length < 2) return [];
    return [{ name: `${id}.${setting.key}`, levels, shows: ({ page, look }: Place) => look === "noor" && places[id]!.includes(page) }];
  }) : []));
}

function blockFactors(): PlacedFactor[] {
  const at: Partial<Record<StorefrontBlockSlot, readonly GalleryPage[]>> = {
    topBar: PUBLIC, header: PUBLIC, desktopNav: PUBLIC, mobileNav: PUBLIC, footer: PUBLIC, card: CARDS, listing: LISTINGS, gallery: ["product"], buyBox: ["product"],
  };
  // Noor draws its own header, footer and card; its menu, gallery and buy form are the store's.
  const own = new Set<StorefrontBlockSlot>(["topBar", "header", "desktopNav", "mobileNav", "footer", "card"]);
  return (Object.keys(STOREFRONT_BLOCK_REGISTRY) as StorefrontBlockSlot[]).flatMap((slot) => {
    const pages = at[slot] ?? [];
    const shows = ({ page, look, width }: Place) => pages.includes(page) && !(own.has(slot) && look === "noor")
      && !(slot === "desktopNav" && width < 1024) && !(slot === "mobileNav" && width >= 1024);
    const variants = Object.keys(STOREFRONT_BLOCK_REGISTRY[slot]);
    // A block of one variant (the card, the buy box) is its settings; of several, its variants each with one setting changed.
    if (variants.length === 1) {
      return settingChoices(storefrontVariantSpec(slot, variants[0]!).settings).map(({ path, values }) => ({ name: `${slot}.${path}`, levels: values.map(String), shows }));
    }
    const levels = variants.flatMap((variant) => {
      const spec = storefrontVariantSpec(slot, variant);
      const defaults = spec.defaults as Record<string, unknown>;
      const changed = settingChoices(spec.settings).flatMap(({ path, values }) => values.filter((value) => defaults[path] !== value && value !== undefined).map((value) => `${variant}+${path}=${String(value)}`));
      return [variant, ...changed];
    });
    return [{ name: slot, levels, shows }];
  });
}

const schemaOf = (key: string) => (storefrontThemeBlocksSchema as unknown as { shape: Record<string, SettingsSchema> }).shape[key]!;

let factorsOnce: PlacedFactor[] | null = null;
export function combinationFactors(): PlacedFactor[] {
  factorsOnce ??= [
    { name: "page", levels: [...PAGES], shows: () => true },
    { name: "look", levels: ["store", "noor"], shows: () => true },
    { name: "width", levels: COMBINATION_WIDTHS.map(String), shows: () => true },
    { name: "state", levels: Object.keys(STATES), shows: (place, level) => STATES[level]!(place) },
    { name: "locale", levels: ["en", "bn", "ar"], shows: () => true },
    { name: "scheme", levels: ["light", "dark"], shows: () => true },
    { name: "colours", levels: [...STOREFRONT_THEME_PALETTE_KEYS, "own", ...Object.keys(COMBINATION_BRANDS).map((name) => `brand-${name}`)], shows: () => true },
    ...settingChoices(storefrontThemeTokensSchema)
      .filter(({ path }) => !/^(?:colors|darkColors|colorScheme$|pagePaint)/.test(path))
      .map(({ path, values }): PlacedFactor => ({
        name: `token.${path}`, levels: values.map(String),
        shows: ({ page }) => (path.startsWith("image") ? CARDS.includes(page) : path === "headerTone" || path === "colorSchemeToggle" ? PUBLIC.includes(page) : true),
      })),
    { name: "logo", levels: ["words", "picture"], shows: ({ page }) => PUBLIC.includes(page) },
    { name: "menu", levels: ["compact", "large"], shows: ({ page }) => PUBLIC.includes(page) },
    { name: "languages", levels: ["one", "choice"], shows: ({ page }) => PUBLIC.includes(page) },
    { name: "navigation.source", levels: (settingChoices(storefrontNavigationSchema)[0]?.values ?? []).map(String), shows: ({ page }) => PUBLIC.includes(page) },
    ...blockFactors(),
    ...noorSkinFactors(),
    ...settingChoices(schemaOf("listing")).filter(({ path }) => !path.startsWith("layout.")).map(({ path, values }): PlacedFactor => ({ name: `listing.${path}`, levels: values.map(String), shows: ({ page }) => LISTINGS.includes(page) })),
    { name: "toolbar", levels: ["chosen", "all", "none"], shows: ({ page }) => LISTINGS.includes(page) },
    { name: "results", levels: ["large", "extremes", "few", "one", "none"], shows: ({ page }) => LISTINGS.includes(page) },
    { name: "goods", levels: ["ordinary", "extremes"], shows: ({ page }) => page === "home" },
    { name: "home", levels: Object.keys(HOMES), shows: ({ page, look }, level) => page === "home" && (look === "store" || level in NOOR_HOMES) },
    { name: "product", levels: [...PRODUCTS], shows: ({ page }) => page === "product" },
    { name: "offers", levels: [...OFFERS], shows: ({ page }) => page === "product" },
    { name: "compared", levels: [...COMPARED], shows: ({ page }) => page === "compare" },
    { name: "journal", levels: [...JOURNALS], shows: ({ page }, level) => page === "journal" || (page === "article" && level !== "none") },
    { name: "giftCard", levels: [...GIFT_CARDS], shows: ({ page }) => page === "gift-card" },
    { name: "payment", levels: [...PAYMENTS], shows: ({ page }) => page === "pay" },
    { name: "details", levels: ["plain", "tabs", "dense-tabs"], shows: ({ page }) => page === "product" },
    { name: "below", levels: ["chosen", "all"], shows: ({ page }) => page === "product" },
    { name: "sticky.phone", levels: ["none", "buy-bar"], shows: ({ page, width }) => page === "product" && width < 768 },
    { name: "sticky.desktop", levels: ["none", "product-bar"], shows: ({ page, width }) => page === "product" && width >= 1024 },
    { name: "cart", levels: [...CARTS], shows: ({ page }) => page === "cart" },
    { name: "cart.summary", levels: [...PRIVATE_CART_PRESETS], shows: ({ page }) => page === "cart" },
    { name: "checkout.summary", levels: [...STOREFRONT_PRIVATE_SUMMARY_PLACEMENTS], shows: ({ page }) => page === "sample-checkout" },
    { name: "checkout.payment", levels: [...STOREFRONT_PAYMENT_CHOICE_STYLES], shows: ({ page }) => page === "sample-checkout" },
    { name: "receipt.layout", levels: [...STOREFRONT_RECEIPT_LAYOUTS], shows: ({ page }) => page === "sample-receipt" },
    { name: "account.navigation", levels: [...STOREFRONT_ACCOUNT_NAVIGATION_STYLES], shows: ({ page }) => page === "sample-account" },
  ];
  return factorsOnce;
}

/** Combinations that have hurt (docs/UI-VERIFICATION.md), and every page once: in every run, whatever the pairs. */
const RISKY: CombinationRow[] = [
  { page: "product", look: "noor", width: "360", state: "scrolled", locale: "bn", "sticky.phone": "buy-bar", product: "long-words", details: "dense-tabs" },
  { page: "product", look: "noor", width: "1280", state: "scrolled", locale: "en", "sticky.desktop": "product-bar", product: "fashion", details: "dense-tabs" },
  { page: "product", look: "store", width: "1024", state: "scrolled", desktopNav: "sticky-category-bar", "sticky.desktop": "product-bar", details: "dense-tabs", product: "electronics" },
  { page: "product", look: "store", width: "320", state: "top", locale: "ar", details: "dense-tabs", product: "long-words" },
  { page: "product", look: "noor", width: "320", state: "options", locale: "ar", details: "dense-tabs", product: "huge-price" },
  { page: "product", look: "store", width: "360", state: "top", locale: "bn", product: "huge-price", "token.typeScale": "display" },
  { page: "cart", look: "store", width: "360", state: "returned", locale: "bn", cart: "three" },
  { page: "cart", look: "noor", width: "360", state: "errors", locale: "bn", cart: "one" },
  { page: "category", look: "store", width: "360", state: "filters", locale: "bn", "listing.filters.style": "bar-dropdowns", results: "large" },
  { page: "category", look: "noor", width: "360", state: "top", locale: "bn", results: "extremes" },
  { page: "home", look: "noor", width: "360", state: "menu", locale: "ar", menu: "large" },
  { page: "product", look: "noor", width: "360", state: "options", locale: "en", product: "long-words" },
  // The header over the opening's photo, in both schemes, and the menu opened from it.
  { page: "home", look: "noor", width: "360", state: "top", locale: "bn", scheme: "light", home: "shelf", "noor_header.transparent_home": "true", "noor_hero.layout": "overlay" },
  { page: "home", look: "noor", width: "1280", state: "top", locale: "en", scheme: "light", home: "shelf", "noor_header.transparent_home": "true", "noor_hero.layout": "overlay" },
  { page: "home", look: "noor", width: "1280", state: "top", locale: "bn", scheme: "dark", home: "shelf", "noor_header.transparent_home": "true", "noor_hero.layout": "overlay", logo: "picture" },
  { page: "home", look: "noor", width: "390", state: "scrolled", locale: "ar", scheme: "dark", home: "shelf", "noor_header.transparent_home": "true", "noor_hero.layout": "overlay" },
  { page: "home", look: "noor", width: "1440", state: "focus", locale: "en", scheme: "light", home: "shelf", "noor_header.transparent_home": "true", "noor_hero.layout": "overlay" },
  // Paper: an order with a payment left on it, and its receipt.
  { page: "account-order", look: "store", width: "1024", state: "print", locale: "en", scheme: "light" },
  { page: "account-order", look: "noor", width: "768", state: "print", locale: "bn", scheme: "dark" },
  { page: "sample-receipt", look: "store", width: "768", state: "print", locale: "bn", scheme: "dark" },
  { page: "cart", look: "store", width: "360", state: "scriptless", locale: "bn" },
  { page: "cart", look: "noor", width: "1280", state: "scriptless", locale: "en" },
  { page: "product", look: "store", width: "360", state: "added", locale: "bn", offers: "sets" },
  { page: "product", look: "noor", width: "360", state: "top", locale: "bn", offers: "sets" },
  { page: "product", look: "noor", width: "1280", state: "top", locale: "en", offers: "own-set" },
  // Every kind of page as most buyers first meet it: a phone in Bangla, a computer in English.
  ...PAGES.flatMap((page) => (["store", "noor"] as const).flatMap((look) => [
    { page, look, width: "360", state: "top", locale: "bn" },
    { page, look, width: "1280", state: "top", locale: "en" },
  ])),
];

const PLACES: Place[] = PAGES.flatMap((page) => (["store", "noor"] as const).flatMap((look) => COMBINATION_WIDTHS.map((width) => ({ page, look, width }))));

/**
 * The difficult goods (goods.ts) on the pages that sell them: the product
 * page with every pair of a good and a setting that draws or sells it, and a
 * category whose shelf is full of them, with the cards' settings.
 */
interface GoodsPlace { page: "product" | "category"; look: Look; width: number; choices?: string }
const GOODS_WIDTHS = [360, 390, 768, 1280, 1440] as const;
const GOODS_PLACES: GoodsPlace[] = (["store", "noor"] as const).flatMap((look) => GOODS_WIDTHS.flatMap((width) => [
  ...GOOD_FACTORS.choices.map((choices) => ({ page: "product" as const, look, width, choices })),
  { page: "category" as const, look, width },
]));
/** The settings that decide how a good is shown and sold; every other one meets the ordinary shop alone. */
const SELLING = /^(?:locale|gallery|buyBox\..+|noor_(?:product|card)\..+|sticky\..+|details|card\..+|token\.(?:density|typeScale|image.+)|listing\.(?:paging|phoneLayout|maxColumns|filters\.style)|toolbar)$/;

function goodsFactors(): Array<Factor<GoodsPlace>> {
  const always = (name: string, levels: readonly string[]) => ({ name, levels: [...levels], shows: () => true });
  return [
    always("page", ["product", "category"]), always("look", ["store", "noor"]), always("width", GOODS_WIDTHS.map(String)),
    ...(Object.keys(GOOD_FACTORS) as Array<keyof typeof GOOD_FACTORS>).map((name) => ({
      name, levels: [...GOOD_FACTORS[name]], shows: (place: GoodsPlace) => place.choices !== undefined && goodFactorShows(name, place.choices),
    })),
    { name: "shelf", levels: ["0", "1", "2", "3"], shows: ({ page }: GoodsPlace) => page === "category" },
    ...combinationFactors().filter(({ name }) => SELLING.test(name)),
    always("state", ["top"]), always("scheme", ["light"]), always("colours", ["own"]), always("menu", ["compact"]),
  ];
}
/** Goods that have hurt: every run starts with them. */
const HARD_GOODS: CombinationRow[] = [
  // 30 December 2026: the thumbnails stood below the fold under a tall photo, and a choice scrolled the page to them.
  { page: "product", look: "store", width: "390", choices: "1", values: "11", photos: "each", gallery: "portrait", swatch: "none", stock: "in", kind: "plain", "sticky.phone": "buy-bar" },
  { page: "product", look: "store", width: "1280", choices: "2", values: "11", photos: "each", gallery: "thumbs-below", swatch: "photo", stock: "some-out", kind: "plain" },
  { page: "product", look: "store", width: "390", choices: "0", fields: "text", photos: "two", kind: "plain", stock: "in" },
  { page: "product", look: "noor", width: "390", choices: "1", values: "11", photos: "each", swatch: "colour", stock: "in", kind: "plain" },
  { page: "product", look: "noor", width: "1280", choices: "3", values: "40", photos: "tall", stock: "some-out", kind: "plain" },
  { page: "category", look: "store", width: "390", shelf: "0" },
  { page: "category", look: "noor", width: "390", shelf: "1" },
];

export const COMBINATION_SETS = {
  pair: (seed: number) => coveringArray({ factors: combinationFactors(), places: PLACES, first: RISKY, seed }),
  goods: (seed: number) => coveringArray({ factors: goodsFactors(), places: GOODS_PLACES, first: HARD_GOODS, seed }),
} as const;
export type CombinationSetName = keyof typeof COMBINATION_SETS;

const built = new Map<string, CombinationSet>();
/** Every combination of a seed: all pairs, the rows that have hurt first. */
export function combinations(seed: number, set: CombinationSetName = "pair"): CombinationSet {
  const key = `${set}-${seed}`;
  if (!built.has(key)) built.set(key, COMBINATION_SETS[set](seed));
  return built.get(key)!;
}

// ─── A row as a page ──────────────────────────────────────────────────────

const typed = (level: string): unknown => (level === "true" ? true : level === "false" ? false : level);

/** `variant+path=value`: a block variant with one of its settings changed. */
function blockLevel(slot: StorefrontBlockSlot, level: string) {
  const [variant = "", change] = level.split("+");
  const settings = storefrontBlockDefault(slot, variant).settings as Record<string, unknown>;
  if (!change) return { variant, settings };
  const [path = "", value = ""] = change.split("=");
  return { variant, settings: settingWith(settings, path, typed(value)) };
}

const WORDS = {
  announcement: { en: "Free delivery inside Dhaka on orders over ৳3,000", bn: "ঢাকার ভেতরে ৳৩,০০০ টাকার বেশি অর্ডারে ডেলিভারি ফ্রি", ar: "توصيل مجاني داخل دكا للطلبات فوق ٣٠٠٠" },
  tagline: { en: "Handwoven sarees and genuine electronics, delivered across Bangladesh.", bn: "হাতে বোনা শাড়ি ও আসল ইলেকট্রনিকস, সারা দেশে ডেলিভারি।", ar: "ساري منسوج يدويًا وإلكترونيات أصلية." },
} as const;

/** The sections of a home level, each in one of its variants (a different one per row). */
function homeSections(row: CombinationRow, index: number, noor: boolean): StorefrontSection[] {
  const words = row.locale === "bn" ? BANGLA_LONG.slice(0, BANGLA_LONG.lastIndexOf(" ", 80)) : row.locale === "ar" ? ARABIC_TEXT : null;
  const pick = (type: StorefrontSectionType, position: number) => {
    const variants = sectionVariants(type);
    const settings = structuredClone(variants[(index * 7 + position) % variants.length]!.settings);
    // The merchant's words in the store's language, at their longest.
    if (words && "title" in settings) settings.title = words;
    if (words && Array.isArray(settings.slides)) settings.slides = (settings.slides as Array<Record<string, unknown>>).map((slide) => (slide.heading ? { ...slide, heading: words } : slide));
    return { ...contentSection(type, `${type}-${position}`), settings } as StorefrontSection;
  };
  if (noor) return NOOR_HOMES[row.home!]!.map(([type, skin], position) => ({ ...pick(type, position), skin: { app: `${NOOR_ID}/${skin}`, values: {} } }) as StorefrontSection);
  return HOMES[row.home!]!.flatMap((type, position) => {
    const section = pick(type, position);
    const layout = String((section.settings as Record<string, unknown>).layout);
    // Banners in a row need a neighbour with the same layout to share it.
    return type === "banner" && layout !== "full" ? [section, { ...section, id: `${section.id}-b` } as StorefrontSection] : [section];
  });
}

function colours(level: string, theme: StorefrontThemeDocument) {
  if (level === "own") return theme.tokens.colors;
  if (level.startsWith("brand-")) return storefrontBrandPalette(COMBINATION_BRANDS[level.slice(6) as keyof typeof COMBINATION_BRANDS]);
  return { ...STOREFRONT_THEME_PALETTES[level as StorefrontThemePaletteKey] };
}

function rowTheme(row: CombinationRow, index: number): StorefrontThemeDocument {
  const noor = row.look === "noor";
  const locale = row.locale as "en" | "bn" | "ar";
  let theme = noor ? noorTheme(baseTheme()) : baseTheme();
  // Its sections first: a skin's settings below go into them.
  if (row.page === "home") theme.pages.home = homeSections(row, index, noor);
  for (const slot of Object.keys(STOREFRONT_BLOCK_REGISTRY) as StorefrontBlockSlot[]) {
    if (row[slot]) theme = withBlock(theme, slot, blockLevel(slot, row[slot]!));
  }
  for (const [name, level] of Object.entries(row)) {
    if (name.startsWith("token.")) theme.tokens = settingWith(theme.tokens, name.slice(6), typed(level));
    else if (name.startsWith("card.")) theme.blocks.card = settingWith(theme.blocks.card, `settings.${name.slice(5)}`, typed(level));
    else if (name.startsWith("buyBox.")) theme.blocks.product.buyBox = settingWith(theme.blocks.product.buyBox, `settings.${name.slice(7)}`, typed(level));
    else if (name.startsWith("listing.")) theme.blocks.listing = settingWith(theme.blocks.listing, name.slice(8), typed(level));
    else if (name.startsWith("noor_")) {
      const [skin = "", key = ""] = name.split(".");
      const unit = Object.entries(theme.apps?.skins ?? {}).find(([, value]) => value?.app === `${NOOR_ID}/${skin}`)?.[1];
      if (unit) unit.values = { ...unit.values, [key]: typed(level) as string | boolean };
      for (const section of skin === "noor_hero" ? theme.pages.home : []) {
        if ("skin" in section && section.skin?.app === `${NOOR_ID}/${skin}`) section.skin.values = { ...section.skin.values, [key]: typed(level) as string | boolean };
      }
    }
  }
  // Dropdown filters are never open by themselves: the one pair the schema refuses keeps the filters' style.
  if (!schemaOf("listing").safeParse(theme.blocks.listing).success) theme.blocks.listing = settingWith(theme.blocks.listing, "filters.openByDefault", false);
  const colors = colours(row.colours!, theme);
  // The customiser's one choice of the header's colour (theme-color-edits.ts `setHeaderTone`), unless the row names the header's own.
  if (row["token.headerTone"] && !row.header) theme.blocks.header = settingWith(theme.blocks.header, "settings.rowTone", row["token.headerTone"] === "light" ? "page" : "header");
  theme.tokens = { ...theme.tokens, colors, darkColors: storefrontDarkPalette(colors), colorScheme: row.scheme as "light" | "dark" };
  if (row["navigation.source"]) theme.blocks.navigation = { ...theme.blocks.navigation, source: row["navigation.source"] as typeof theme.blocks.navigation.source };
  if (row.toolbar && row.toolbar !== "chosen") theme.blocks.listing = { ...theme.blocks.listing, toolbar: (row.toolbar === "all" ? Object.keys(STOREFRONT_LISTING_TOOLBAR) : []) as typeof theme.blocks.listing.toolbar };
  const product = theme.blocks.product;
  if (row.below === "all") product.below = Object.keys(STOREFRONT_PRODUCT_MODULES) as typeof product.below;
  product.sticky = { phone: (row["sticky.phone"] ?? product.sticky.phone) as typeof product.sticky.phone, desktop: (row["sticky.desktop"] ?? product.sticky.desktop) as typeof product.sticky.desktop };
  if (theme.blocks.topBar.variant !== "none") theme.blocks.topBar = settingWith(theme.blocks.topBar, "settings.text", WORDS.announcement[locale]);
  theme.blocks.footer = settingWith(settingWith(theme.blocks.footer, "settings.tagline", WORDS.tagline[locale]), "settings.about", index % 2 ? WORDS.tagline[locale] : "");
  if (row["checkout.summary"]) theme.blocks.checkout = settingWith(theme.blocks.checkout, "summary", row["checkout.summary"]);
  if (row["checkout.payment"]) theme.blocks.checkout = settingWith(theme.blocks.checkout, "paymentChoices", row["checkout.payment"]);
  if (row["receipt.layout"]) theme.blocks.receipt = { ...theme.blocks.receipt, layout: row["receipt.layout"] as typeof theme.blocks.receipt.layout };
  if (row["account.navigation"]) theme.blocks.account = { navigation: row["account.navigation"] } as typeof theme.blocks.account;
  const arrangement = row["cart.summary"] && !noor ? privateCartPresetArrangement(row["cart.summary"] as (typeof PRIVATE_CART_PRESETS)[number]) : null;
  if (arrangement) theme.privatePages = { ...theme.privatePages, pages: { ...theme.privatePages.pages, cart: arrangement } };
  if (row.page === "landing") {
    theme.pages.landing = { "eid-sale": {
      title: locale === "bn" ? BANGLA_LONG : "Eid sale 2026", description: WORDS.tagline[locale],
      sections: noor ? noorLandingSections() : [contentSection("hero", "landing-hero"), contentSection("deal_block", "landing-deal"), contentSection("faq", "landing-faq")],
    } };
  }
  return theme;
}

function rowScenario(row: CombinationRow, index: number): GalleryScenario {
  const cart = row.cart ?? (["drawer", "returned"].includes(row.state!) ? "three" : null);
  const results = row.results;
  return {
    product: (row.product ?? "fashion") as ProductScenario,
    ...(row.choices ? { good: goodIndex(row) } : row.shelf ? { goodsShelf: Number(row.shelf) } : {}),
    ...(row.locale === "en" ? {} : { locale: row.locale as "bn" | "ar" }),
    ...(row.look === "noor" ? { noor: "active" as const } : {}),
    ...(row.menu === "compact" ? { menu: "compact" as const } : {}),
    ...(row.logo === "picture" ? { logo: true } : {}),
    ...(row.languages === "choice" && row.locale === "en" ? { localization: true } : {}),
    ...(results === "none" ? { listing: "empty" as const } : results === "few" ? { listing: "small" as const } : results === "one" ? { catalogSize: 1 as const } : {}),
    ...(results === "extremes" || row.goods === "extremes" ? { extremes: true } : {}),
    ...(row.details && row.details !== "plain" ? { productInfo: row.details as "tabs" | "dense-tabs" } : {}),
    ...(row.below === "all" ? { productContent: true } : {}),
    ...(row.offers ? { offers: row.offers as GalleryScenario["offers"] } : {}),
    ...(row.compared ? { compared: row.compared as GalleryScenario["compared"] } : {}),
    ...(row.journal ? { journal: row.journal as GalleryScenario["journal"] } : {}),
    ...(row.giftCard ? { giftCard: row.giftCard as GalleryScenario["giftCard"] } : {}),
    ...(row.payment ? { payment: row.payment as GalleryScenario["payment"] } : {}),
    ...(row.home === "memory" ? { storage: recentStorage() } : {}),
    ...(cart && cart !== "empty" ? { cart: row.locale === "bn" && cart === "three" ? "bangla" as const : cart as "one" | "three" | "ten" | "sold-out" } : {}),
    // Most rows are a store that delivers; every eighth has not set its delivery up, and says so.
    ...(index % 8 === 7 ? {} : { delivering: true }),
    ...(row.state === "loading" ? { slowCheckMs: 4000 } : {}),
  };
}

/**
 * One setting changed at a time over a theme as it ships, on every page and
 * at every size where it is on screen: a change no page shows is a setting
 * that says nothing. The base itself is the row without `setting`.
 */
export interface SingleChange { id: string; row: CombinationRow; setting: string | null; ground: string }
const SETTINGS = /^(?:token\.|topBar|header$|desktopNav|mobileNav|footer|card\.|listing|gallery|buyBox\.|noor_|navigation\.|toolbar|sticky\.|cart\.|checkout\.|receipt\.|account\.)/;
function noorDefault(setting: string): boolean {
  const [name = "", level] = setting.split("=");
  const [skin, key] = name.split(".");
  const field = NOOR_EXTENSION.skins.find(({ id }) => id === skin)?.settings.find((each) => each.key === key) as { default?: unknown } | undefined;
  return field?.default !== undefined && String(field.default) === level;
}

/** What a setting stands on: alone it is another setting's silence, not its own. */
const WITH: ReadonlyArray<[RegExp, CombinationRow]> = [
  [/^listing\.band=inline/, { "listing.filters.style": "bar-dropdowns" }],
  [/^listing\.(?:band=beside-filters|filters\.(?:ruled|searchPlacement))/, { "listing.filters.style": "sidebar-dense" }],
  [/^listing\.(?:links|phoneBanner)/, { toolbar: "all" }],
  [/^noor_(?:header\.transparent_home|hero\.position=center)/, { "noor_hero.layout": "overlay" }],
];
/** The store's own parts that Noor draws instead: their settings wait, folded, for the day it does not. */
const DRAWN_BY_NOOR = /^(?:gallery|buyBox\.)/;
let singles: SingleChange[] | null = null;
export function singleChanges(): SingleChange[] {
  if (singles) return singles;
  singles = (["store", "noor"] as const).flatMap((look) => (["home", "category", "search", "product", "cart", "sample-checkout", "sample-receipt", "sample-account"] as const).flatMap((page) => ([360, 1280] as const).flatMap((width) => {
    const place: Place = { page, look, width };
    const base: CombinationRow = {
      page, look, width: String(width), state: "top", locale: "en", scheme: "light", colours: "own", menu: "large",
      ...(page === "home" ? { home: "shelf" } : page === "product" ? { product: "electronics", below: "all" } : page === "cart" ? { cart: "three" } : {}),
    };
    const changes = combinationFactors().filter((factor) => SETTINGS.test(factor.name) && !(look === "noor" && DRAWN_BY_NOOR.test(factor.name))).flatMap((factor) =>
      factor.levels.filter((level) => factor.shows(place, level)).map((level) => {
        const setting = `${factor.name}=${level}`;
        const ground = { ...base, ...WITH.find(([pattern]) => pattern.test(setting))?.[1] };
        return { setting, ground, row: { ...ground, [factor.name]: level } };
      }))
      // The theme's own value, written or left out, is no change; nor is its own block as it ships, without the words of the sample.
      .filter(({ setting, ground, row }) => {
        const slot = setting.split("=")[0]!;
        const own = (rowTheme(ground, 0).blocks as Record<string, { variant?: string }>)[slot]?.variant;
        const shipped = own ? { ...ground, [slot]: own } : ground;
        const changed = JSON.stringify(rowTheme(row, 0));
        return !noorDefault(setting) && changed !== JSON.stringify(rowTheme(ground, 0)) && changed !== JSON.stringify(rowTheme(shipped, 0));
      });
    const grounds = new Map([base, ...changes.map(({ ground }) => ground)].map((ground) => [JSON.stringify(ground), ground]));
    return [...[...grounds.values()].map((row) => ({ setting: null, row, ground: row })), ...changes].map(({ setting, row, ground }) => ({ id: "", setting, row, ground: JSON.stringify(ground) }));
  }))).map((change, index) => ({ ...change, id: `one-0-${index}` }));
  return singles;
}

const COMBINATION_ID = /^(pair|goods|one)-(\d+)-(\d+)$/;
const entries = new Map<string, GalleryEntry>();

/** `pair-<seed>-<row>` or `goods-<seed>-<row>` as a gallery entry, made on request (every server process answers every id). */
export function combinationEntry(id: string): GalleryEntry | null {
  const match = COMBINATION_ID.exec(id);
  if (!match) return null;
  const known = entries.get(id);
  if (known) return known;
  const one = match[1] === "one";
  const index = one ? 0 : Number(match[3]);
  const row = one ? singleChanges()[Number(match[3])]?.row : combinations(Number(match[2]), match[1] as CombinationSetName).rows[index];
  if (!row) return null;
  const theme = rowTheme(row, index);
  const parsed = storefrontThemeDocumentSchema.safeParse(theme);
  if (!parsed.success) throw new Error(`Combination ${id} is not a theme the store saves: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  const entry: GalleryEntry = {
    id, family: "pairs", title: Object.entries(row).map(([name, level]) => `${name}=${level}`).join(", "),
    page: row.page as GalleryPage, theme, focus: WHOLE_PAGE, scenario: rowScenario(row, index),
  };
  entries.set(id, entry);
  return entry;
}
