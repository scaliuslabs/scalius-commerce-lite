// The upgrade chain (../storefront-theme.md, "Compatibility"): a stored theme
// document of an older version is upgraded when it is read, one version at a
// time, and then parsed for the current version's structure (a key it does
// not know is left out, read-repair.ts; only a save is strict). The next save
// stores the current version; nothing is written on read.
//
// A step is pure JSON in, JSON out (no I/O, no clock) and changes only the
// parts it finds: app templates and page presets carry parts of a document
// (their tokens, blocks, skins and sections) and run through the same steps.
// Section types keep their own chains in the registry (`upgrades` beside
// `version`, sections.ts), run on every section list after the document steps.

import {
  STOREFRONT_THEME_MIN_CONTRAST,
  STOREFRONT_THEME_MIN_MUTED_ERROR_DISTANCE,
  isStorefrontThemeHexColor,
  storefrontThemeColorDistance,
  storefrontThemeContrast,
  storefrontThemeMix,
} from "./contrast";
import { STOREFRONT_THEME_DOCUMENT_VERSION, storefrontThemeDocumentSchema, type StorefrontThemeDocument } from "./document";
import { STOREFRONT_SECTION_REGISTRY, type StorefrontSectionSettingsUpgrade } from "./sections";
import { storefrontPrivatePageDefaults } from "./private-pages";
import { repairStoredStorefrontTheme, type StorefrontThemeReadRepair } from "./read-repair";
import { privateCartPresetArrangement, privateDrawerWith, type PrivatePageArrangement } from "./private-arrangement";
import { PRIVATE_ANATOMY_VERSION } from "./private-anatomy";
import { privatePagesCompiledCurrent, privatePagesCompiledIntact, readStoredPrivatePages, uncompiledPrivatePages, type PrivatePagesHeld } from "./private-layout";

/**
 * The oldest stored version that still reads. Migration 0155 reset every
 * stored theme to version 10, so the chain starts there.
 */
export const STOREFRONT_THEME_OLDEST_READABLE_VERSION = 10 as const;

type Json = Record<string, unknown>;

/** One document step: a document (or a part of one) at version `n` in, at `n + 1` out. */
export type StorefrontThemeDocumentUpgrade = (document: Json) => Json;

/** `<plugin id>/<name>` as version 10 named an app surface: the name kebab-case. */
const V10_APP_KEY = /^([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?)\/([a-z][a-z0-9-]{0,47})$/;

/** Every `app` and `template` value that names an app surface, with its name's hyphens as underscores. */
function snakeAppKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snakeAppKeys);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    if ((key === "app" || key === "template") && typeof entry === "string") {
      const match = V10_APP_KEY.exec(entry);
      return [key, match ? `${match[1]}/${match[2]!.replaceAll("-", "_")}` : entry];
    }
    return [key, snakeAppKeys(entry)];
  }));
}

/** The core section types version 11 wrote kebab-case. */
const V11_KEBAB_SECTION_TYPES: ReadonlySet<string> = new Set([
  "usp-strip", "category-tiles", "product-rail", "product-grid", "deal-block", "product-tabs", "shop-by",
  "banner-mosaic", "brand-wall", "utility-cards", "endless-grid", "seo-text", "recently-viewed",
]);
/** The skin units version 11 wrote kebab-case (`apps.skins` keys). */
const V11_KEBAB_SKIN_UNITS: ReadonlySet<string> = new Set(["product-card", "product-main", "listing-main"]);

/** Each section list of a (partial) document through `map`: the homepage, each landing page, each page template, each named layout. */
function mapSectionLists(document: Json, map: (list: unknown) => unknown): Json {
  const pages = document.pages;
  const each = (record: unknown) => isRecord(record)
    ? Object.fromEntries(Object.entries(record).map(([key, page]) => [key, isRecord(page) && "sections" in page
      ? { ...page, sections: map(page.sections) }
      : page]))
    : record;
  const layouts = "layouts" in document ? { layouts: each(document.layouts) } : {};
  if (!isRecord(pages)) return { ...document, ...layouts };
  const next: Json = { ...pages };
  if ("home" in pages) next.home = map(pages.home);
  if ("landing" in pages) next.landing = each(pages.landing);
  if ("templates" in pages) next.templates = each(pages.templates);
  return { ...document, ...layouts, pages: next };
}

/** Version 11 → 12: core section types and skin units in snake_case. */
function snakeCoreNames(document: Json): Json {
  const snake = (name: string) => name.replaceAll("-", "_");
  const sections = (list: unknown) => Array.isArray(list)
    ? list.map((section) => isRecord(section) && typeof section.type === "string" && V11_KEBAB_SECTION_TYPES.has(section.type)
      ? { ...section, type: snake(section.type) }
      : section)
    : list;
  const next = mapSectionLists(document, sections);
  const apps = next.apps;
  if (isRecord(apps) && isRecord(apps.skins)) {
    next.apps = { ...apps, skins: Object.fromEntries(Object.entries(apps.skins).map(([unit, skin]) => [V11_KEBAB_SKIN_UNITS.has(unit) ? snake(unit) : unit, skin])) };
  }
  return next;
}

/** The product modules version 12 wrote kebab-case; `warranty` drew nothing (the buy box shows it) and goes. */
const V12_PRODUCT_MODULES: Readonly<Record<string, string | null>> = {
  "key-attributes": "key_attributes", "about-bullets": "about_bullets", "spec-table": "spec_table",
  "content-blocks": "content_blocks", "compare-similar": "compare_similar", "recently-viewed": "recently_viewed",
  warranty: null,
};

/**
 * The last version stored with the kebab-case module ids: version 13 first
 * shipped (in builds before its release) with them. Later versions never carry
 * them, so those names (and `warranty`) are free again from version 14.
 * Versions 12 and lower are renamed by the 12 → 13 step.
 */
const LAST_KEBAB_PRODUCT_MODULES_VERSION = 13;

/**
 * A (partial) document's product modules under their one snake_case name.
 * Renaming can meet a module already listed under its new name (a list holding
 * `spec-table` and `spec_table`): it keeps the first, so the list still reads.
 */
function snakeProductModules(document: Json): Json {
  const blocks = document.blocks;
  const product = isRecord(blocks) ? blocks.product : undefined;
  if (!isRecord(blocks) || !isRecord(product) || !Array.isArray(product.below)) return document;
  const seen = new Set<string>();
  const below = product.below.flatMap((module: unknown) => {
    if (typeof module !== "string") return [module];
    const name = Object.hasOwn(V12_PRODUCT_MODULES, module) ? V12_PRODUCT_MODULES[module] ?? null : module;
    if (name === null || seen.has(name)) return [];
    seen.add(name);
    return [name];
  });
  return { ...document, blocks: { ...blocks, product: { ...product, below } } };
}

/**
 * Version 12 → 13: the tokens name a colour scheme and the brand a logo for
 * dark pages (a stored theme keeps what its buyers saw: the light scheme, no
 * dark colours, no switch, no dark logo), and the product modules take their
 * snake_case names.
 */
function lightColorScheme(document: Json): Json {
  const next = snakeProductModules(document);
  const { tokens, brand } = next;
  return {
    ...next,
    ...(isRecord(tokens) ? { tokens: { ...tokens, colorScheme: "light", darkColors: null, colorSchemeToggle: false } } : {}),
    ...(isRecord(brand) ? { brand: { ...brand, darkLogo: null } } : {}),
  };
}

/**
 * Version 13 → 14: the blocks gain the buyer's private pages (`cart`,
 * `cartDrawer`, `checkout`, `receipt`, `account`), each with the choice that
 * draws its page as before. Only a whole stored document takes them: an app
 * template's blocks are the ones it sets, and one written before this step
 * sets none of them, so applying it keeps the merchant's.
 */
/** The private pages' blocks as version 14 named them (the cart's two went in version 15). */
const V14_PRIVATE_PAGE_BLOCKS = ["cart", "cartDrawer", "checkout", "receipt", "account"] as const;

function privatePageBlocks(document: Json): Json {
  const { blocks } = document;
  if (typeof document.template !== "string" || !isRecord(blocks)) return document;
  const defaults: Record<string, unknown> = {
    cart: { summary: "side" },
    cartDrawer: { width: "standard", recommendations: "shown" },
    ...storefrontPrivatePageDefaults(),
  };
  const added = Object.fromEntries(V14_PRIVATE_PAGE_BLOCKS
    .filter((key) => !(key in blocks))
    .map((key) => [key, defaults[key]]));
  return { ...document, blocks: { ...blocks, ...added } };
}

/**
 * The anatomy the 14 → 15 step's arrangements are checked against: this
 * build's, since they are this build's presets (drawn from this anatomy's
 * default layouts). Its look was never compiled (`sanitizer: 0`), so the
 * maintenance compile compiles it: a theme with a page paint is drawn in
 * token mode on its paint, never served an empty look marked current.
 */
const V15_ANATOMY = PRIVATE_ANATOMY_VERSION;

/**
 * Version 14 → 15 too: the colours and the dark colours (a document's, or an
 * app template's tokens) drop their stored `ring`. A store saved before kept
 * the action colour there, which a focused field's border did not show on
 * (1.6 to 2.3:1 in three templates); the ring is now made from the colours
 * when they are read (tokens.ts `storefrontThemeFocusRing`), so every stored
 * set, the dark colours made from it included, reads at 3:1.
 */
function unstoredFocusRing(document: Json): Json {
  const { tokens } = document;
  if (!isRecord(tokens)) return document;
  const without = (colors: unknown) => {
    if (!isRecord(colors)) return colors;
    const { ring: _ring, ...rest } = colors;
    return rest;
  };
  return { ...document, tokens: { ...tokens, ...("colors" in tokens ? { colors: without(tokens.colors) } : {}), ...("darkColors" in tokens ? { darkColors: without(tokens.darkColors) } : {}) } };
}

/**
 * Version 14 → 15: the cart page and the drawer are arranged from their
 * parts. `blocks.cart` and `blocks.cartDrawer` go; each choice becomes the
 * arrangement that draws the same page (`summary: top` the cart above the
 * form in the narrow frame, `width: wide` the wide frame, `recommendations:
 * hidden` the drawer without its suggestions; the defaults no arrangement at
 * all). A whole stored document gains `privatePages` (no tokens, words or
 * icons of the theme's); an app template's blocks move
 * into its `privatePages`, so applying it sets only what it set.
 */
function privatePageLayouts(document: Json): Json {
  const blocks = document.blocks;
  if (!isRecord(blocks)) return document;
  const { cart, cartDrawer, ...rest } = blocks;
  // A template's block it set to the default still says so (`{}`), so applying it resets the merchant's.
  const pages: Record<string, PrivatePageArrangement> = {};
  if (isRecord(cart)) pages.cart = (cart.summary === "top" ? privateCartPresetArrangement("top") : undefined) ?? {};
  if (isRecord(cartDrawer)) {
    pages.cartDrawer = privateDrawerWith(undefined, {
      ...(cartDrawer.width === "wide" ? { width: "wide" as const } : {}),
      ...(cartDrawer.recommendations === "hidden" ? { recommendations: false } : {}),
    }) ?? {};
  }
  if (typeof document.template === "string") {
    const stored = Object.fromEntries(Object.entries(pages).filter(([, arrangement]) => Object.keys(arrangement).length > 0));
    return {
      ...document,
      blocks: rest,
      privatePages: { pages: stored, tokens: {}, labels: {}, icons: {}, compiled: { anatomy: V15_ANATOMY, sanitizer: 0, css: {} } },
    };
  }
  if (!("cart" in blocks) && !("cartDrawer" in blocks)) return document;
  return { ...document, blocks: rest, privatePages: { ...(isRecord(document.privatePages) ? document.privatePages : {}), pages } };
}

/** The bottom bar's tabs as objects (`"home"` → `{ kind: "home" }`), so a link tab sits among them. */
function mobileTabObjects(document: Json): Json {
  const blocks = document.blocks;
  if (!isRecord(blocks) || !isRecord(blocks.mobileNav) || !isRecord(blocks.mobileNav.settings)) return document;
  const { settings } = blocks.mobileNav;
  if (!Array.isArray(settings.tabs)) return document;
  const tabs = settings.tabs.map((tab) => typeof tab === "string" ? { kind: tab } : tab);
  return { ...document, blocks: { ...blocks, mobileNav: { ...blocks.mobileNav, settings: { ...settings, tabs } } } };
}

/** The looks version 16 named, each as the look and the style nearest to it; the ones that are gone open as Department. */
const V16_TEMPLATES: Readonly<Record<string, readonly [template: string, style: string]>> = {
  "department-mall": ["department", "ink"],
  boutique: ["boutique", "linen"],
  marketplace: ["department", "signal"],
  "daily-essentials": ["department", "grocer"],
  "showcase-landing": ["one-product", "paper"],
};
/** Token values version 17 leaves out, each as the nearest that stays. */
const V16_TOKENS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  typeScale: { flat: "standard", retail: "standard" },
  radius: { soft: "rounded" },
  buttonShape: { square: "radius" },
  surface: { raised: "hairline" },
};

/** The three looks and their styles, with what the dropped looks alone had left out: see version 16 → 17 below. */
function threeLooks(document: Json): Json {
  let next: Json = { ...document };
  if (typeof next.template === "string") {
    const [template, style] = V16_TEMPLATES[next.template] ?? [next.template, next.style ?? "ink"];
    next = { ...next, template, style };
  }
  if (isRecord(next.brand)) next.brand = { lightLogo: false, ...next.brand };
  if (isRecord(next.tokens)) {
    const { container: _container, ...tokens } = next.tokens;
    next.tokens = Object.fromEntries(Object.entries(tokens).map(([key, value]) => [key, typeof value === "string" ? V16_TOKENS[key]?.[value] ?? value : value]));
  }
  const { blocks } = next;
  if (isRecord(blocks)) {
    const { product, listing } = blocks;
    const changed: Json = { ...blocks };
    if (isRecord(product)) {
      const buyBox = isRecord(product.buyBox) && product.buyBox.variant === "marketplace-3col"
        ? { variant: "classic", settings: { cta: "stack", features: false, details: "below", emi: false, whatsapp: false } }
        : product.buyBox;
      const sticky = isRecord(product.sticky) && "phoneBottom" in product.sticky
        ? { phone: product.sticky.phoneBottom ?? "none", desktop: product.sticky.desktop === "anchor-bar" ? "none" : product.sticky.desktop ?? "none" }
        : product.sticky;
      changed.product = { ...product, ...(buyBox === undefined ? {} : { buyBox }), ...(sticky === undefined ? {} : { sticky }) };
    }
    if (isRecord(listing)) {
      const { phoneBar: _phoneBar, ...rest } = listing;
      changed.listing = rest;
    }
    next.blocks = changed;
  }
  return mapSectionLists(next, (list) => Array.isArray(list) ? list.map((section) => {
    if (!isRecord(section)) return section;
    const settings = isRecord(section.settings) && section.type === "category_tiles" && section.settings.style === "quad"
      ? { ...section.settings, style: "square" }
      : section.settings;
    const keptFrom = typeof section.keptFrom === "string" ? V16_TEMPLATES[section.keptFrom]?.[0] ?? section.keptFrom : undefined;
    return { ...section, ...(settings === undefined ? {} : { settings }), ...(keptFrom === undefined ? {} : { keptFrom }) };
  }) : list);
}

/** The lettering version 17 named, each as the pair nearest to it. */
const V17_TYPOGRAPHY: Readonly<Record<string, string>> = {
  retail: "plain", market: "plain", fresh: "plain", tech: "plain", editorial: "modern", beauty: "modern", heritage: "modern", bilingual: "book",
};
const V17_RADIUS: Readonly<Record<string, string>> = { square: "sharp", subtle: "soft", rounded: "round" };
/** The styles version 17 named, each as the theme and the start for the same goods. */
const V17_STARTS: Readonly<Record<string, readonly [template: string, start: string]>> = {
  ink: ["market", "general"], signal: ["market", "electronics"], grocer: ["daily", "grocery"],
  linen: ["boutique", "clothes"], blush: ["boutique", "beauty"], loom: ["boutique", "clothes"], midnight: ["boutique", "clothes"],
  paper: ["one-product", "single"], bold: ["one-product", "single"],
};
/** A theme named without its style (a section a switch kept from another theme). */
const V17_TEMPLATES: Readonly<Record<string, string>> = { department: "market" };
/** Cards without a line, in the themes that have a grid of their own for their goods: tall photos edge to edge, and one product's few companions. */
const V17_FLAT_GRIDS: Readonly<Record<string, string>> = { boutique: "wall", "one-product": "shelf" };
/** The colours version 17 stored beside the eleven, each as the one it repeated. */
const V17_COLORS: Readonly<Record<string, string>> = {
  card: "background", popover: "background", secondary: "muted", "destructive-foreground": "background",
  "card-foreground": "foreground", "popover-foreground": "foreground", "secondary-foreground": "foreground",
};

/**
 * A private page's token values with the colours that went: each as the one it repeated, or, in a theme that gave it a
 * colour of its own (grey cards on a white page), as that colour itself, so the page keeps its look.
 */
function elevenColorNames(value: unknown, light: Json, dark: Json | null): unknown {
  if (Array.isArray(value)) return value.map((entry) => elevenColorNames(entry, light, dark));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key,
    // One colour a scheme: each name is of its own scheme's colours.
    key === "light" ? elevenColorNames(entry, light, null) : key === "dark" ? elevenColorNames(entry, dark ?? light, null) : elevenColorNames(entry, light, dark)]));
  const moved = typeof value === "string" ? V17_COLORS[value] : undefined;
  if (moved === undefined) return value;
  const own = (colors: Json) => typeof colors[value as string] === "string" && colors[value as string] !== colors[moved];
  const color = (colors: Json) => colors[value as string] ?? colors[moved];
  if (!own(light) && !(dark && own(dark))) return moved;
  return dark ? { light: color(light), dark: color(dark) } : color(light);
}

/**
 * The header, menus, card, listing and footer of version 17 in the choices that stay: the rest follows from the shop's
 * goods and categories. A choice an app's template leaves out stays out: it is the default's.
 */
function fewerBlockChoices(blocks: Json): Json {
  const { desktopNav: _menus, ...next } = blocks;
  const settingsOf = (value: unknown): Json => isRecord(value) && isRecord(value.settings) ? value.settings : {};
  const variantOf = (value: unknown): unknown => isRecord(value) ? value.variant : undefined;
  const { topBar, header, navigation, mobileNav, card, listing, footer } = next;
  if (isRecord(topBar)) {
    const { text = "", link = null } = variantOf(topBar) === "none" ? {} : settingsOf(topBar);
    next.topBar = { ...topBar, variant: "announcement", settings: { text, link } };
  }
  if (isRecord(header)) next.header = { ...header, settings: { talk: "none" } };
  if (isRecord(navigation)) next.navigation = { source: navigation.source === "menu" ? "menu" : "auto" };
  if (isRecord(mobileNav)) {
    next.mobileNav = variantOf(mobileNav) === "bottom-tabs"
      ? { ...mobileNav, settings: { tabs: settingsOf(mobileNav).tabs } }
      : { ...mobileNav, variant: "menu", settings: {} };
  }
  if (isRecord(card)) {
    const { facts, action } = settingsOf(card);
    next.card = { ...card, settings: {
      ...(facts === undefined ? {} : { line: facts === "key-specs" ? "facts" : facts === "swatches" ? "colours" : "none" }),
      ...(action === undefined ? {} : { action: action === "none" ? "none" : "add" }),
    } };
  }
  if (isRecord(listing)) {
    const style = isRecord(listing.filters) ? listing.filters.style : null;
    const layouts: Readonly<Record<string, string>> = { grid: "pictures", "quick-grid": "pictures", list: "rows", shelves: "overview" };
    const variant = variantOf(listing.layout);
    next.listing = {
      ...(isRecord(listing.layout) ? { layout: { ...listing.layout, variant: layouts[String(variant)] ?? variant, settings: {} } } : {}),
      ...(listing.filters === undefined ? {} : { filters: typeof style === "string" && style.startsWith("sidebar") ? "left" : "above" }),
    };
  }
  if (isRecord(footer)) {
    const { tone, about = "" } = settingsOf(footer);
    next.footer = { ...footer, variant: variantOf(footer) === "centered-compact" ? "compact" : "columns", settings: {
      // The directory of categories had no tone of its own.
      ...(tone === undefined && variantOf(footer) !== "directory" ? {} : { tone: tone === "ink" ? "dark" : "light" }), about,
    } };
  }
  return next;
}

const V17_HERO: Readonly<Record<string, string>> = { "contained-banners": "strip", "wide-editorial": "beside", split: "beside", "full-bleed": "cover", "full-screen": "cover" };
const V17_TILES: Readonly<Record<string, string>> = { photo: "tall", "photo-grid": "tall", round: "round", "round-small": "round", "round-row": "round", icons: "tiles", square: "tiles" };

/** The banner, the category pictures and the delivery facts of version 17 in the looks that stay; a look version 17 never had stays, for the check to name. */
function fewerSectionChoices(type: unknown, settings: Json): Json {
  if (type === "hero") return { layout: V17_HERO[String(settings.layout)] ?? settings.layout, slides: settings.slides ?? [] };
  if (type === "category_tiles") return { ...settings, style: V17_TILES[String(settings.style)] ?? settings.style };
  if (type === "usp_strip") return { ...settings, style: settings.style === "ticker" ? "line" : settings.style };
  if (type === "deal_block") return Object.fromEntries(Object.entries(settings).filter(([key]) => key !== "mediaId"));
  if (type !== "banner") return settings;
  const { look: _look, ...banner } = settings;
  return banner;
}

/** The photo arrangements version 17 named, each as the product layout nearest to it. */
const V17_GALLERIES: Readonly<Record<string, string>> = {
  classic: "facts", "thumbs-left": "facts", "thumbs-below": "quick", portrait: "looks", "image-grid": "looks", stacked: "stage",
};
/** Modules of version 17 that are part of the buying part now. */
const V17_BUYING_MODULES: ReadonlySet<unknown> = new Set(["key_attributes", "about_bullets"]);

/** A product block (or part of one) of version 17: its photos and its buy box become one layout with its choices. */
function oneProductLayout(product: unknown): unknown {
  if (!isRecord(product)) return product;
  const { gallery, buyBox, sticky: _sticky, below, ...rest } = product;
  const settings = isRecord(buyBox) && isRecord(buyBox.settings) ? buyBox.settings : {};
  return {
    ...rest,
    ...(gallery === undefined && buyBox === undefined ? {} : {
      layout: (isRecord(gallery) && V17_GALLERIES[String(gallery.variant)]) || "facts",
      quantity: true, secondButton: true, emi: settings.emi === true, whatsapp: settings.whatsapp === true,
    }),
    ...(below === undefined ? {} : { below: Array.isArray(below) ? below.filter((module) => !V17_BUYING_MODULES.has(module)) : below }),
  };
}

/**
 * A colour set of version 17 whose words read on its panels as they do on its page, the error (and sale price) too,
 * which version 17 did not ask. The error takes the nearest shade that does and still stands apart from the lighter
 * words; where there is none, the panels come nearer to the page. So a set version 17 took is one this version takes,
 * and its theme saves; one whose words do not read on the page either stays the merchant's to mend.
 */
function wordsOnPanels(colors: Json): Json {
  const { background: page, foreground: text, muted: panel, destructive: error, "muted-foreground": small } = colors as Record<string, string>;
  if (page === undefined || text === undefined || panel === undefined || error === undefined || small === undefined) return colors;
  if (![page, text, panel, error, small].every(isStorefrontThemeHexColor)) return colors;
  const reads = (color: string, on: string) => storefrontThemeContrast(color, on) >= STOREFRONT_THEME_MIN_CONTRAST;
  const lost = [text, small, error].filter((color) => !reads(color, panel));
  if (lost.length === 0 || ![text, small, error].every((color) => reads(color, page))) return colors;
  const steps = Array.from({ length: 40 }, (_, step) => (step + 1) / 40);
  if (lost.every((color) => color === error)) {
    const ink = storefrontThemeContrast("#000000", page) >= storefrontThemeContrast("#ffffff", page) ? "#000000" : "#ffffff";
    const shade = steps.map((step) => storefrontThemeMix(error, ink, step))
      .find((each) => reads(each, page) && reads(each, panel) && storefrontThemeColorDistance(small, each) >= STOREFRONT_THEME_MIN_MUTED_ERROR_DISTANCE);
    if (shade) return { ...colors, destructive: shade };
  }
  const nearer = steps.map((step) => storefrontThemeMix(panel, page, step)).find((each) => [text, small, error].every((color) => reads(color, each)));
  return nearer ? { ...colors, muted: nearer } : colors;
}

/** Version 17 → 18: one foundation for every theme. The tokens that said how large, how dense and how framed become `grid`. */
function oneFoundation(document: Json): Json {
  const next: Json = { ...document };
  if ("style" in next) {
    const [template, start] = V17_STARTS[String(next.style)] ?? ["market", "general"];
    delete next.style;
    Object.assign(next, { template, start });
  }
  if (isRecord(next.tokens)) {
    const { typeScale: _scale, headingCase: _case, pagePaint: _paint, density, surface, imageFit: _fit, buttonShape, ...tokens } = next.tokens;
    const eleven = (colors: unknown) => isRecord(colors) ? wordsOnPanels(Object.fromEntries(Object.entries(colors).filter(([key]) => !Object.hasOwn(V17_COLORS, key)))) : colors;
    const named = (value: unknown, names: Readonly<Record<string, string>>) => typeof value === "string" ? names[value] ?? value : value;
    next.tokens = {
      ...tokens,
      ...("colors" in tokens ? { colors: eleven(tokens.colors) } : {}),
      ...("darkColors" in tokens ? { darkColors: eleven(tokens.darkColors) } : {}),
      ...("typography" in tokens ? { typography: named(tokens.typography, V17_TYPOGRAPHY) } : {}),
      ...("radius" in tokens ? { radius: buttonShape === "pill" ? "round" : named(tokens.radius, V17_RADIUS) } : {}),
      grid: tokens.grid ?? V17_FLAT_GRIDS[surface === "flat" && !(isRecord(next.apps) && next.apps.template) ? String(next.template) : ""] ?? (surface !== "flat" ? "shelf" : density === "dense" || density === "compact" ? "basket" : "gallery"),
      cardSize: tokens.cardSize ?? "normal",
    };
  }
  if (isRecord(next.blocks)) next.blocks = fewerBlockChoices(next.blocks);
  const { privatePages, blocks, layouts } = next;
  if (isRecord(privatePages) && "tokens" in privatePages) {
    const { colors, darkColors } = isRecord(document.tokens) ? document.tokens : {} as Json;
    next.privatePages = { ...privatePages, tokens: elevenColorNames(privatePages.tokens, isRecord(colors) ? colors : {}, isRecord(darkColors) ? darkColors : null) };
  }
  if (isRecord(blocks) && "product" in blocks) next.blocks = { ...blocks, product: oneProductLayout(blocks.product) };
  if (isRecord(layouts)) next.layouts = Object.fromEntries(Object.entries(layouts).map(([id, layout]) => [id, isRecord(layout) ? {
    ...layout,
    ...("product" in layout ? { product: oneProductLayout(layout.product) } : {}),
    ...("listing" in layout ? { listing: fewerBlockChoices({ listing: layout.listing }).listing } : {}),
  } : layout]));
  return mapSectionLists(next, (list) => Array.isArray(list)
    ? list.map((section) => isRecord(section) ? { ...section, ...(isRecord(section.settings) ? { settings: fewerSectionChoices(section.type, section.settings) } : {}), ...(typeof section.keptFrom === "string" ? { keptFrom: V17_TEMPLATES[section.keptFrom] ?? section.keptFrom } : {}) } : section)
    : list);
}

// ── 18 → 19 ────────────────────────────────────────────────────────────────

/** The themes and starts version 18 named, each as the look for the same goods. */
const V18_STARTS: Readonly<Record<string, readonly [template: string, start: string]>> = {
  general: ["bazaar", "bazaar"], electronics: ["bazaar", "bazaar"], parts: ["bazaar", "shelf"], books: ["bazaar", "shelf"], wholesale: ["bazaar", "shelf"],
  grocery: ["bazaar", "fresh"], pharmacy: ["bazaar", "fresh"], household: ["bazaar", "fresh"],
  small: ["nest", "nest"], food: ["nest", "pantry"], services: ["nest", "nest"], codes: ["volt", "arcade"], tickets: ["studio", "studio"],
  clothes: ["studio", "studio"], shoes: ["studio", "street"], beauty: ["nest", "glow"], baby: ["nest", "nest"], single: ["volt", "day"],
};
const V18_TEMPLATES: Readonly<Record<string, readonly [template: string, start: string]>> = {
  market: ["bazaar", "bazaar"], daily: ["bazaar", "fresh"], simple: ["nest", "nest"], boutique: ["studio", "studio"], "one-product": ["volt", "day"],
};
/** How version 18's grids stood: goods across at the widest, what parted them, the room round sections, and whether a card had an edge. */
const V18_GRIDS: Readonly<Record<string, { across: number; gap: string; room: string; shape: string }>> = {
  shelf: { across: 5, gap: "close", room: "close", shape: "box" },
  basket: { across: 6, gap: "close", room: "close", shape: "box" },
  rows: { across: 3, gap: "close", room: "close", shape: "beside" },
  menu: { across: 3, gap: "close", room: "close", shape: "beside" },
  wall: { across: 4, gap: "touching", room: "medium", shape: "plain" },
  gallery: { across: 3, gap: "wide", room: "airy", shape: "plain" },
};
const V18_FRAMES: Readonly<Record<string, string>> = { portrait: "tall", phone: "tall", landscape: "wide" };
const V18_BUTTONS: Readonly<Record<string, string>> = { sharp: "square", soft: "soft", round: "pill" };
/** What each of the five product layouts fixed, as the choices a merchant now has. */
const V18_PRODUCTS: Readonly<Record<string, Json>> = {
  facts: { photos: "below", width: "half", phonePhotos: "small", facts: "table", detailsAt: "below", buyNow: true, sum: false },
  quick: { photos: "below", width: "half", phonePhotos: "dots", facts: "line", detailsAt: "beside", buyNow: false, sum: false },
  looks: { photos: "grid", width: "large", phonePhotos: "dots", facts: "line", detailsAt: "beside", buyNow: false, sum: false },
  stage: { photos: "stack", width: "large", phonePhotos: "small", facts: "line", detailsAt: "beside", buyNow: false, sum: false },
  order: { photos: "below", width: "half", phonePhotos: "dots", facts: "line", detailsAt: "beside", buyNow: true, sum: true },
};

/** `whole`: a stored document's block, which states everything; an app template states only what it changes and keeps the default's rest. */
function freeProductChoices(value: unknown, whole: boolean): unknown {
  if (!isRecord(value)) return value;
  const { layout, quantity, secondButton, fewFacts: _fewFacts, ...product } = value;
  return {
    ...(whole || layout !== undefined ? V18_PRODUCTS[String(layout)] ?? V18_PRODUCTS.quick : {}),
    ...(whole ? { optionWords: "soft", optionColours: "dots", details: "folds", bar: "phone" } : {}),
    ...(whole || secondButton !== undefined ? { buttons: secondButton === true ? "side" : "one" } : {}),
    ...(whole || quantity !== undefined ? { amount: quantity === false ? "cart" : "beside" } : {}),
    ...product,
  };
}

const freeListingChoices = (value: unknown, whole: boolean): unknown => isRecord(value) ? {
  ...value, ...(whole ? { head: "words", groups: "pills", more: "button" } : {}),
  ...(isRecord(value.layout) && value.layout.variant === "auto" ? { layout: { ...value.layout, variant: "pictures" } } : {}),
} : value;

/** Every choice by itself: what a theme, a grid or a product layout fixed becomes the choices it stood for. */
function freeChoices(document: Json): Json {
  const next: Json = { ...document };
  const whole = "pages" in document;
  if ("template" in next || "start" in next) {
    const [template, start] = V18_STARTS[String(next.start)] ?? V18_TEMPLATES[String(next.template)] ?? [next.template, next.start];
    Object.assign(next, { template, ...(start === undefined ? {} : { start }) });
  }
  const stated = V18_GRIDS[isRecord(next.tokens) ? String(next.tokens.grid) : ""];
  const grid = stated ?? V18_GRIDS.shelf!;
  if (isRecord(next.tokens)) {
    const { grid: _grid, cardSize, ...tokens } = next.tokens;
    const across = cardSize === "small" ? grid.across + 1 : cardSize === "large" ? grid.across - 1 : grid.across;
    next.tokens = {
      ...(whole ? { titles: "medium", titleSide: "start", capitals: false, buttonEffect: "shade", secondButton: "line", photoGround: "none", photoFit: "whole" } : {}),
      ...(whole || "radius" in tokens ? { buttonShape: V18_BUTTONS[String(tokens.radius)] ?? "soft" } : {}),
      ...(whole || stated ? { room: grid.room, gap: grid.gap, across: Math.min(6, Math.max(3, across)), acrossPhone: grid.shape === "beside" ? 1 : 2 } : {}),
      ...tokens,
      ...("radius" in tokens ? { radius: tokens.radius === "soft" ? "round" : tokens.radius } : {}),
      ...("imageRatio" in tokens ? { imageRatio: V18_FRAMES[String(tokens.imageRatio)] ?? tokens.imageRatio } : {}),
    };
  }
  if (isRecord(next.blocks)) {
    const { header, card, listing, product } = next.blocks;
    const settingsOf = (block: Json): Json => isRecord(block.settings) ? block.settings : {};
    next.blocks = {
      ...next.blocks,
      ...(isRecord(header) ? { header: { ...header, settings: { ...(whole ? { over: false, menu: "panel", phoneMenu: "words" } : {}), ...settingsOf(header) } } } : {}),
      ...(isRecord(card) ? { card: { ...card, settings: {
        ...(whole ? { words: "start", price: "quiet" } : {}), ...(whole || stated ? { shape: grid.shape } : {}),
        ...(whole || "line" in settingsOf(card) ? { line: settingsOf(card).line ?? "none" } : {}),
        ...(whole || "action" in settingsOf(card) ? { button: settingsOf(card).action === "add" ? "plus" : "none" } : {}),
      } } } : {}),
      ...("listing" in next.blocks ? { listing: freeListingChoices(listing, whole) } : {}),
      ...("product" in next.blocks ? { product: freeProductChoices(product, whole), ...(whole ? { cart: { after: "drawer" } } : {}) } : {}),
    };
  }
  if (isRecord(next.layouts)) next.layouts = Object.fromEntries(Object.entries(next.layouts).map(([id, layout]) => [id, isRecord(layout) ? {
    ...layout,
    ...("product" in layout ? { product: freeProductChoices(layout.product, whole) } : {}),
    ...("listing" in layout ? { listing: freeListingChoices(layout.listing, whole) } : {}),
  } : layout]));
  return mapSectionLists(next, (list) => Array.isArray(list)
    ? list.map((section) => !isRecord(section) ? section : {
      ...section,
      ...(section.type === "hero" && isRecord(section.settings) ? { settings: { tall: false, words: "start", ground: "soft", ...section.settings, layout: section.settings.layout === "beside" ? "half" : section.settings.layout } } : {}),
      ...(typeof section.keptFrom === "string" && Object.hasOwn(V18_TEMPLATES, section.keptFrom) ? { keptFrom: V18_TEMPLATES[section.keptFrom]![0] } : {}),
    })
    : list);
}

/**
 * The document steps by the version they upgrade from: entry `n` turns a
 * version `n` document into version `n + 1`. compat.test.ts requires one for
 * every version from the oldest readable one to the one before the current.
 *
 * - 10 → 11: an app's section, block, skin and template names are snake_case
 *   (the manifest's identifier rule, plugins/manifest-patterns.ts), so every
 *   `<plugin id>/<name>` the document names (an app section's `app`, a skin's
 *   or product block's `app`, `apps.template`) reads with the name's hyphens
 *   as underscores: the name its app now declares.
 * - 11 → 12: core names follow the same rule: every core section type
 *   (`usp-strip` → `usp_strip`) and every `apps.skins` unit
 *   (`product-card` → `product_card`) reads with its hyphens as underscores,
 *   as the storefront protocol names them (skin targets, `section:<type>`).
 * - 12 → 13: tokens gain `colorScheme`, `darkColors` and `colorSchemeToggle`,
 *   the brand `darkLogo`; a stored theme (or an app template's tokens) reads
 *   as the light scheme with no dark colours, no switch and no dark logo, so
 *   its pages paint exactly as before; `blocks.product.below` names its
 *   modules in snake_case (`spec-table` → `spec_table`) and drops `warranty`,
 *   which drew nothing.
 * - 13 → 14: a stored document's blocks gain the private pages' blocks with
 *   the choices that draw each page as before (`privatePageBlocks`); app
 *   templates and page presets are left as they are.
 * - 14 → 15: the cart page and drawer are arranged from their parts
 *   (`privatePageLayouts`): their blocks become the arrangements that draw
 *   the same pages, under the document's new `privatePages`; and the colours
 *   no longer store a focus ring (`unstoredFocusRing`): it is made from them
 *   when they are read.
 * - 15 → 16: the bottom bar's tabs are objects (`mobileTabObjects`), the
 *   store's destinations as `{ kind }`, so a theme's link tab sits among them.
 * - 16 → 17: three looks with styles (`threeLooks`): `template` names one of
 *   them and `style` the style nearest to the look it was; the page has one
 *   width (no `container` token), titles two sizes, corners three choices and
 *   buttons two, and a card no shadow; `product.sticky` is one choice for
 *   phones and one for computers (the section links are gone); the listing's
 *   one phone bar needs no name; the facts column reads as the one buy box,
 *   the four-in-one tiles as square ones.
 * - 17 → 18: one foundation (`oneFoundation`): `template` and `start` name the
 *   theme and the goods the look stood for; four pairs of lettering, three
 *   corners, eleven colours that read on the panels too (`wordsOnPanels`), and `grid` in place of density, surface, photo
 *   fit, title size, capitals, button shape and page paint; the header,
 *   menus, card, listing and footer in their few choices (`fewerBlockChoices`);
 *   and one layout of five (`oneProductLayout`) in place of the product page's
 *   gallery, buy box and sticky bars.
 * - 18 → 19: every choice by itself (`freeChoices`): `template` and `start`
 *   name the look for the same goods; what a grid, a card size or one of five
 *   product layouts fixed becomes the choices it stood for, so the shop keeps
 *   its colours, words and sections and stands as near as it did.
 */
export const STOREFRONT_THEME_DOCUMENT_UPGRADES: Readonly<Record<number, StorefrontThemeDocumentUpgrade>> = {
  10: (document) => snakeAppKeys(document) as Json,
  11: snakeCoreNames,
  12: lightColorScheme,
  13: privatePageBlocks,
  14: (document) => unstoredFocusRing(privatePageLayouts(document)),
  15: mobileTabObjects,
  16: threeLooks,
  17: oneFoundation,
  18: freeChoices,
};

/** A chain: the versions it reads, its document steps and each section type's own. */
export interface StorefrontThemeUpgradeChain {
  oldest: number;
  current: number;
  documents: Readonly<Record<number, StorefrontThemeDocumentUpgrade>>;
  /** A core section type's version and steps; null for an app section or an unknown type. */
  section(type: string): { version: number; upgrades: Readonly<Record<number, StorefrontSectionSettingsUpgrade>> } | null;
}

/** The chain of this build: the document steps above and the section registry's. */
export const STOREFRONT_THEME_UPGRADE_CHAIN: StorefrontThemeUpgradeChain = {
  oldest: STOREFRONT_THEME_OLDEST_READABLE_VERSION,
  current: STOREFRONT_THEME_DOCUMENT_VERSION,
  documents: STOREFRONT_THEME_DOCUMENT_UPGRADES,
  section: (type) => Object.hasOwn(STOREFRONT_SECTION_REGISTRY, type)
    ? STOREFRONT_SECTION_REGISTRY[type as keyof typeof STOREFRONT_SECTION_REGISTRY]
    : null,
};

/** Why a stored document did not upgrade. */
export class StorefrontThemeUpgradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorefrontThemeUpgradeError";
  }
}

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failure(error: unknown, what: string): StorefrontThemeUpgradeError {
  return error instanceof StorefrontThemeUpgradeError
    ? error
    : new StorefrontThemeUpgradeError(`${what} failed (${error instanceof Error ? error.name : "error"}).`);
}

/**
 * One section at its type's current version: the type's own steps applied to
 * its settings. App sections and unknown types are returned as they are (the
 * schema decides); a version above the current one stays, and fails the schema.
 */
export function upgradeStorefrontSection(section: unknown, chain: StorefrontThemeUpgradeChain = STOREFRONT_THEME_UPGRADE_CHAIN): unknown {
  if (!isRecord(section) || typeof section.type !== "string") return section;
  const entry = chain.section(section.type);
  const from = section.version;
  if (!entry || typeof from !== "number" || !Number.isInteger(from) || from >= entry.version) return section;
  let settings: unknown = section.settings;
  for (let version = from; version < entry.version; version += 1) {
    const step = entry.upgrades[version];
    if (!step) throw new StorefrontThemeUpgradeError(`No upgrade for ${section.type} sections from version ${version}.`);
    try {
      settings = step(settings);
    } catch (error) {
      throw failure(error, `The ${section.type} section upgrade from version ${version}`);
    }
  }
  return { ...section, version: entry.version, settings };
}

/** A section list with every section upgraded; anything that is not a list is returned as it is. */
export function upgradeStorefrontSectionList(list: unknown, chain: StorefrontThemeUpgradeChain = STOREFRONT_THEME_UPGRADE_CHAIN): unknown {
  return Array.isArray(list) ? list.map((section) => upgradeStorefrontSection(section, chain)) : list;
}

/** The section lists of a (partial) current document upgraded: the homepage, each landing page, each page template. */
function upgradeSectionLists(document: Json, chain: StorefrontThemeUpgradeChain): Json {
  return mapSectionLists(document, (list) => upgradeStorefrontSectionList(list, chain));
}

/**
 * A document (or part of one) of any readable version at the current version:
 * the document steps from its `version`, then every section's own steps. The
 * result is not validated (callers parse it strictly). Throws a
 * `StorefrontThemeUpgradeError` for a version that does not read or a step
 * that fails.
 */
export function upgradeStorefrontThemeDocument(value: unknown, chain: StorefrontThemeUpgradeChain = STOREFRONT_THEME_UPGRADE_CHAIN): Json {
  if (!isRecord(value)) throw new StorefrontThemeUpgradeError("A theme document is an object.");
  const from = value.version;
  if (typeof from !== "number" || !Number.isInteger(from)) throw new StorefrontThemeUpgradeError("A theme document states its version.");
  if (from < chain.oldest) throw new StorefrontThemeUpgradeError(`Version ${from} is older than the oldest readable version (${chain.oldest}).`);
  if (from > chain.current) throw new StorefrontThemeUpgradeError(`Version ${from} is newer than this store reads (${chain.current}).`);
  let document: Json = value;
  for (let version = from; version < chain.current; version += 1) {
    const step = chain.documents[version];
    if (!step) throw new StorefrontThemeUpgradeError(`No upgrade from version ${version}.`);
    try {
      document = { ...step(document), version: version + 1 };
    } catch (error) {
      throw failure(error, `The upgrade from version ${version}`);
    }
  }
  // A version 13 document from a build that still wrote kebab-case module ids
  // reads through the same mapping as the 12 → 13 step; an older one already
  // took that step.
  const named = from === LAST_KEBAB_PRODUCT_MODULES_VERSION ? snakeProductModules(document) : document;
  return upgradeSectionLists(named, chain);
}

/**
 * A stored document at any version without a template for a buyer's private
 * page: the cart once took template sections (`pages.templates.cart`), drawn
 * around the cart outside its private root. A private page takes none now
 * (pages.ts), so a stored one is dropped when read and the rest of the
 * document reads as it was; a save that names one is refused.
 */
function withoutPrivatePageTemplates(document: Json): Json {
  const pages = document.pages;
  if (!isRecord(pages) || !isRecord(pages.templates) || !Object.hasOwn(pages.templates, "cart")) return document;
  const { cart: _dropped, ...templates } = pages.templates;
  return { ...document, pages: { ...pages, templates } };
}

/** How many rounds a read repairs before it gives up (each round repairs every issue it found). */
const READ_REPAIR_ROUNDS = 4;

/** A stored document read through the chain: the current document, the version it was stored at, and what the read repaired. */
export type StoredStorefrontThemeRead =
  | {
    ok: true;
    document: StorefrontThemeDocument;
    storedVersion: number;
    /** Values the read repaired (read-repair.ts); absent when none. */
    repairs?: StorefrontThemeReadRepair[];
    /** What the stored document held that a theme cannot set (dropped here); the maintenance compile refuses the pages it reached. */
    held?: PrivatePagesHeld[];
  }
  | { ok: false; reason: string };

/**
 * Reads a stored document (JSON text or a parsed value): upgraded, then
 * parsed for its structure (a key this build does not know is left out). A read never runs the write policy
 * (`storefrontThemeDocumentPolicyIssues`): a document a later build's policy
 * refuses still reads and draws as it was saved, and is refused only when it
 * is saved again. Nor does it fail on a value a check with a save reason
 * refuses (a link, a tab, a slide's product): that value is repaired
 * (read-repair.ts: never drawn as a working link) and listed in `repairs`.
 * What a theme cannot set on a private page (a stylesheet,
 * its chrome, its search, files, a content block) is dropped first, as the
 * stored path alone does (`held`): the theme reads, and its private pages
 * draw the store's default look until the maintenance compile compiles the
 * rest and refuses the pages those fields reached. A compile is served only
 * while this build made it and its fingerprint matches the source; any other
 * reads as never compiled (never half a look).
 */
export function readStoredStorefrontThemeDocument(value: unknown): StoredStorefrontThemeRead {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return { ok: false, reason: "The stored theme is not JSON." };
    }
  }
  const upgraded = upgradedForRead(parsed);
  if (!upgraded.ok) return upgraded;
  const released = readStoredPrivatePages(upgraded.document.privatePages);
  // The stored input a compile's fingerprint covers: before any repair, so it matches every later read.
  const stored: Json = "privatePages" in upgraded.document ? { ...upgraded.document, privatePages: released.value } : upgraded.document;
  const read = repairedRead(stored);
  if (!read.ok) return read;
  // A compile is served only while it belongs to this source (its fingerprint) and this build made it; a
  // stored document holding what a theme cannot set is compiled by maintenance, its held pages refused there.
  const privatePages = read.document.privatePages;
  const document = privatePagesCompiledCurrent(privatePages) && !privatePagesCompiledIntact(stored, privatePages)
    ? { ...read.document, privatePages: uncompiledPrivatePages(privatePages) }
    : read.document;
  return {
    ok: true,
    document,
    storedVersion: (parsed as Json).version as number,
    ...(read.repairs.length > 0 ? { repairs: read.repairs } : {}),
    ...(released.held.length > 0 ? { held: released.held } : {}),
  };
}

/** A sent document read: the current document and what the read repaired, or why it does not read. */
export type SentStorefrontThemeRead =
  | { ok: true; document: StorefrontThemeDocument; repairs?: StorefrontThemeReadRepair[] }
  | { ok: false; reason: string };

/**
 * Reads a theme document another build of this platform sent (the storefront
 * reading the API's layout or preview answer, either Worker deployed first):
 * the strict parse first, the request path's one cost for a valid document;
 * otherwise the stored read's own steps without what only a stored row needs
 * (the held fields, the compile's fingerprint): upgraded from an older
 * version, then parsed for its structure with the same repairs (a key this
 * build does not know is left out, a member of a closed list it does not know
 * reads as the default for that one value, a refused link as none), each
 * listed in `repairs`. A document of a newer version than this build reads,
 * one that is not an object or states no version, and one a repair does not
 * reach do not read.
 */
export function readSentStorefrontThemeDocument(value: unknown): SentStorefrontThemeRead {
  const strict = storefrontThemeDocumentSchema.safeParse(value);
  return strict.success ? { ok: true, document: strict.data } : repairSentStorefrontThemeDocument(value);
}

/** `readSentStorefrontThemeDocument` past its strict parse: for a caller that ran it (and keeps what this returns). */
export function repairSentStorefrontThemeDocument(value: unknown): SentStorefrontThemeRead {
  const upgraded = upgradedForRead(value);
  if (!upgraded.ok) return upgraded;
  const read = repairedRead(upgraded.document);
  if (!read.ok) return read;
  return { ok: true, document: read.document, ...(read.repairs.length > 0 ? { repairs: read.repairs } : {}) };
}

/** A document of any readable version at the current one, without what no document holds now (both reads). */
function upgradedForRead(value: unknown): { ok: true; document: Json } | { ok: false; reason: string } {
  try {
    return { ok: true, document: withoutPrivatePageTemplates(upgradeStorefrontThemeDocument(value)) };
  } catch (error) {
    return { ok: false, reason: error instanceof StorefrontThemeUpgradeError ? error.message : "The theme did not upgrade." };
  }
}

/** The current-version document parsed for its structure, repairing what a read repairs (read-repair.ts); both reads. */
function repairedRead(document: Json): { ok: true; document: StorefrontThemeDocument; repairs: StorefrontThemeReadRepair[] } | { ok: false; reason: string } {
  let candidate = document;
  const repairs: StorefrontThemeReadRepair[] = [];
  // A repair can let a check that waited on the shape run (a list's own checks): a few rounds settle it.
  for (let round = 0; ; round += 1) {
    const result = storefrontThemeDocumentSchema.safeParse(candidate);
    if (result.success) return { ok: true, document: result.data, repairs };
    const repaired = round < READ_REPAIR_ROUNDS ? repairStoredStorefrontTheme(candidate, result.error.issues, repairs) : null;
    if (!repaired) {
      // The one that stopped the read, not one a repair would have settled.
      const issue = result.error.issues.find((each) => !repairStoredStorefrontTheme(candidate, [each], repairs)) ?? result.error.issues[0];
      return { ok: false, reason: `${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "invalid"}` };
    }
    candidate = repaired.document;
    repairs.push(...repaired.repairs);
  }
}

/**
 * Parses a stored document: upgraded from any readable version, then strictly
 * parsed as the current one. Null for an unreadable document; callers decide
 * what that means (the dashboard fails closed, the storefront renders the
 * default theme).
 */
export function parseStoredStorefrontThemeDocument(value: string | null | undefined): StorefrontThemeDocument | null {
  if (!value) return null;
  const read = readStoredStorefrontThemeDocument(value);
  return read.ok ? read.document : null;
}
