/**
 * Every gallery entry, derived from the theme registry itself
 * (`@scalius/shared/storefront-theme`): each template on each page kind,
 * each section type with each closed choice its schema allows, each block
 * variant with its settings, the listing and product composites, the tokens
 * and palettes, the app surfaces, the page kinds and the Bangla and RTL
 * presences. Each entry is a theme document plus the fixture scenario its
 * page reads, and the region the audit scopes to (`focus`).
 *
 * Nothing here renders: the real pages do, with the fixture API (`api.ts`).
 */
import {
  PRIVATE_CART_PRESETS,
  privateCartPresetArrangement,
  STOREFRONT_ACCOUNT_NAVIGATION_STYLES,
  STOREFRONT_BLOCK_REGISTRY,
  STOREFRONT_PAYMENT_CHOICE_STYLES,
  STOREFRONT_PRIVATE_SUMMARY_PLACEMENTS,
  STOREFRONT_RECEIPT_LAYOUTS,
  STOREFRONT_CARD_ACTIONS,
  STOREFRONT_CARD_FACTS,
  STOREFRONT_PRODUCT_MODULES,
  STOREFRONT_PRODUCT_STICKY,
  STOREFRONT_LISTING_TOOLBAR,
  STOREFRONT_SECTION_REGISTRY,
  STOREFRONT_SECTION_TYPES,
  STOREFRONT_TEMPLATE_IDS,
  STOREFRONT_THEME_PALETTES,
  STOREFRONT_THEME_PALETTE_KEYS,
  storefrontBlockDefault,
  storefrontNavigationSchema,
  storefrontSectionDefault,
  storefrontTemplateTheme,
  storefrontThemeBlocksSchema,
  storefrontDarkPalette,
  storefrontThemeDocumentSchema,
  storefrontThemeTokensSchema,
  storefrontVariantSpec,
  type StorefrontBlockSlot,
  type StorefrontSection,
  type StorefrontSectionType,
  type StorefrontTemplateId,
  type StorefrontSkinRef,
  type StorefrontThemeDocument,
  STOREFRONT_PAGE_TEMPLATES,
} from "@scalius/shared/storefront-theme";
import { ARABIC_TEXT, BANGLA_LONG, cardProduct, type ProductScenario } from "./fixtures";
import { fixtureProductSoldOut, GALLERY_KIT, galleryCartSeed, galleryCustomerCart, type GalleryCartSeed } from "./cart-seed";
import { SECTION_CONTENT } from "./section-content";
import type { GalleryPaying, GalleryPayingPage } from "./paying";
import type { COMPARED, GIFT_CARDS, JOURNALS, OFFERS, PAYMENTS } from "./pages";
import { settingVariants, settingChoices, settingWith, type SettingsSchema } from "./variants";
import { NOOR_ID, noorLandingSections, noorTheme } from "./noor";
import { combinationEntry } from "./combinations";
import { GALLERY_SHOPS, shopTagline, type GalleryShop } from "./shops";
import { NOOR_SECTION_FIXTURES, NOOR_REPEATED_FIXTURES, repeatedNoorValues } from "./noor-content";

export type GalleryPage =
  | "home" | "landing" | "product" | "category" | "collection" | "brand" | "search" | "cart" | "page"
  /** Beside the shelves (gallery/pages.ts): the comparison, the journal, a gift card's balance, the page an order is paid on. */
  | "compare" | "journal" | "article" | "gift-card" | "pay"
  /** The theme editor's sample pages (the entry's theme as a live preview's draft). */
  | "sample-checkout" | "sample-receipt" | "sample-account"
  /** The buyer's own account page (signed out: its sign-in view), where a theme's chrome may draw. */
  | "account"
  /** The account's own pages as a signed-in buyer gets them (gallery/account.ts), and a guest's claim thread. */
  | GalleryAccountPage
  /** The payment step, the payment page, the receipt and the account order of an order paid in parts or by a kept card (gallery/paying.ts). */
  | GalleryPayingPage;

/** The account's pages the rendered gate draws under a theme's look (every page `PRIVATE_PAGE_ROUTES.account` names but its orders and an order, which the sample account and its own tests draw). */
export const GALLERY_ACCOUNT_PAGES = [
  "account-inbox", "account-thread", "account-order", "account-profile", "account-profile-dialog", "account-profile-error", "account-profile-remove-address", "account-profile-remove-card",
  "account-reviews", "account-gift-cards", "account-downloads", "account-warranties", "account-warranty-claim-form", "warranty-claim", "account-order-paid",
] as const;
export type GalleryAccountPage = (typeof GALLERY_ACCOUNT_PAGES)[number];

/** The part of the page an entry is about: axe and the harness checks look only here. */
export interface GalleryFocus {
  include: string[];
  exclude?: string[];
}

export interface GalleryScenario {
  /** One whole shop, with its own goods, categories and words (shops.ts). */
  shop?: GalleryShop;
  /** An app's block of every kind in the cart drawer's footer (five lines in a crowded drawer). */
  drawerFooterKinds?: boolean;
  /** The cart check answers this many milliseconds late (a slow API): the private pages' gate draws the slow path. */
  slowCheckMs?: number;
  product?: ProductScenario;
  /** Merchant-authored product detail panels alongside the description. */
  productInfo?: "tabs" | "dense-tabs";
  /** What these pages hold (gallery/pages.ts). */
  compared?: (typeof COMPARED)[number];
  journal?: (typeof JOURNALS)[number];
  giftCard?: (typeof GIFT_CARDS)[number];
  payment?: (typeof PAYMENTS)[number];
  /** Sets and other products' offers under the product's own. */
  offers?: (typeof OFFERS)[number];
  /** Real authored body blocks, with their module enabled. */
  productContent?: boolean;
  /** Checkout readiness refuses the inline COD form. */
  checkout?: "no-cod";
  /** A part is due now, or the payment keeps the buyer's card (gallery/paying.ts). */
  paying?: GalleryPaying;
  /** The page's presence: `bn` (the root speaks Bangla) or `ar` (an Arabic, RTL subfolder). */
  locale?: "bn" | "ar";
  /** The listing's results: a large catalogue (default), none, or a few. */
  listing?: "large" | "empty" | "small";
  /** Every list leads with the catalogue's worst: the longest name, the highest price, photos of odd shapes. */
  extremes?: boolean;
  /** A finite product universe shared by section, listing and browser continuation reads. */
  catalogSize?: 0 | 1 | 3 | 200;
  /** A shop that has just begun: no menu, no categories, no brands or reviews, and no photo on anything it sells. */
  young?: true;
  /** Configured section media IDs do not resolve (for example, deleted uploads). */
  missingSectionMedia?: boolean;
  /** Real packed Noor through the production host; missing exercises core slot fallback. */
  noor?: "active" | "missing";
  /** A small authored menu; omitted retains the 1,000+ link stress fixture. */
  menu?: "compact";
  /** `localStorage` the browser starts with (a saved cart); the quality audit seeds it before the page loads. */
  storage?: Record<string, string>;
  /** An app draws blocks at the checkout targets (the layout lists the `checkout` page). */
  checkoutBuyerUi?: boolean;
  /** The store sells to the United Kingdom too, and an address app completes its street lines (the layout names it). */
  addressApp?: boolean;
  /** A second market and a second language: the footer draws its country and language forms. */
  localization?: boolean;
  /** The gallery's listing app is installed (listing-app.tsx): a third-party listing skin over the store's embeds. */
  listingApp?: boolean;
  /** Apps float over the page (float-app.ts): this many chat buttons, and with `more` a bar and a dialog; the store asks for consent. */
  floats?: { buttons: 1 | 2 | 3; more?: true };
  /** The header has the merchant's logo. */
  logo?: boolean;
  /** The cart page opens with these lines in the browser's cart (none: an empty cart). */
  cart?: GalleryCartSeed;
  /** The store delivers in Bangladesh (a zone for every address, a city with its thanas): Place order is on. */
  delivering?: boolean;
  /** With `checkoutBuyerUi`: an app draws every node kind and tone in the summary, below the cart and under a line. */
  buyerUiKinds?: boolean;
  /** An app block on a line and in the summary, and an add-on row, whose words run 120 letters (English and Bangla). */
  longWords?: boolean;
  /** The store asks the buyer to tick its terms before placing the order. */
  requireTerms?: boolean;
  /** The cart check asks for a protection decision on the first line (declining needs agreement) and prices an add-on into the second. */
  lineStates?: boolean;
  /**
   * The customer's cart and its protection app (`arcade.protection`, cart-seed.ts `GALLERY_CUSTOMER`):
   * the account line offered protection (`offer`), or two accounts protected (`protected`). Its blocks replace the other apps'.
   */
  customer?: "offer" | "protected";
  /**
   * The gallery's theme app for buyer pages is installed (chrome-app.ts), its header and footer skins asking
   * to draw there: with the stylesheet a theme writes (`theme`) or a hostile one (`forged`).
   */
  buyerChrome?: "theme" | "forged";
  /** A probe theme app of its own instead (chrome-app-extension.ts `installGalleryProbeChromeApp`). */
  buyerChromeApp?: string;
}

/** Required state setup: a closed drawer is not evidence of an open drawer. */
export type GalleryInteraction = {
  /** Only below this viewport width; other widths are explicitly not applicable. */
  maxWidth?: number;
} & (
  | {
      click: string;
      /** Selector that must become visible after the action. */
      expectVisible: string;
    }
  | { select: string; value: string; expectVisible?: string }
  /** Types one key at a time, then waits for the expected result if specified. */
  | { type: string; text: string; expectVisible?: string }
  /** Layout: the first visible match sits inside the container's element and box (a control on its bar, a form in its footer). */
  | { expectInside: string; container: string }
  /** Layout: the two first visible matches share one row (neither wrapped below the other). */
  | { expectSameRow: [string, string] }
  /** Layout: the first visible match starts within the first screen (the page at its top), or within `fold` px (a short phone's screen). */
  | { expectAboveFold: string; fold?: number }
  /** Layout: the first visible match of the first reaches the second (they meet or overlap; no gap shows the page). */
  | { expectTouching: [string, string] }
);

export interface GalleryEntry {
  id: string;
  family: string;
  title: string;
  page: GalleryPage;
  theme: StorefrontThemeDocument;
  focus: GalleryFocus;
  scenario: GalleryScenario;
  interact?: GalleryInteraction[];
  /** Narrow widths the audit adds for this entry, whatever widths a run asks for: a layout that must hold at 320 px. */
  widths?: number[];
}

export const WHOLE_PAGE: GalleryFocus = { include: ["body"] };
const MAIN: GalleryFocus = { include: ["#main-content"] };
const CHROME: GalleryFocus = { include: ["body"], exclude: ["#main-content", "footer"] };
const FOOTER: GalleryFocus = { include: ["footer"] };
const sectionFocus = (id: string): GalleryFocus => ({ include: [`[data-section-id="${id}"]`] });
const OPEN_MENU: GalleryInteraction = { click: "#mobile-menu-toggle", maxWidth: 1024, expectVisible: '#mobile-menu-panel[aria-hidden="false"]' };

export function entryId(...parts: string[]): string {
  return parts
    .join("--")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function clone(theme: StorefrontThemeDocument): StorefrontThemeDocument {
  return structuredClone(theme) as StorefrontThemeDocument;
}

const ANNOUNCEMENT = { text: "Free delivery inside Dhaka on orders over ৳3,000", link: "/delivery" };
const FOOTER_WORDS = {
  tagline: "Handwoven sarees and genuine electronics, delivered across Bangladesh.",
  about: "Nakshi Bazar started as one stall in New Market in 2009.\n\nToday we ship to all 64 districts from our warehouse in Tejgaon, with cash on delivery and official warranty.",
  copyright: "Nakshi Bazar Limited",
};

/** A section of the type with the fixture content and these settings on top. */
export function contentSection(type: StorefrontSectionType, id: string, settings: Record<string, unknown> = {}): StorefrontSection {
  const base = storefrontSectionDefault(type, id);
  return { ...base, settings: { ...base.settings, ...SECTION_CONTENT[type].settings, ...settings } } as StorefrontSection;
}

/** The sections a block entry shows on the home page under the header. */
export const HOME_SHOWCASE = (): StorefrontSection[] => [
  contentSection("hero", "hero"),
  contentSection("category_tiles", "tiles"),
  contentSection("product_rail", "rail"),
];

const isEmpty = (value: unknown) =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

/** A template's own section, with the fixture content wherever the template leaves it empty. */
function filledSection(section: StorefrontSection): StorefrontSection {
  if (section.type === "app") return section;
  const content = SECTION_CONTENT[section.type].settings;
  const current = section.settings as Record<string, unknown>;
  // Editorial settings are one shape per layout: fill only that shape's keys.
  const settings = { ...current };
  for (const [key, value] of Object.entries(content)) {
    if (section.type === "editorial" && !(key in current)) continue;
    if (isEmpty(current[key])) settings[key] = value;
  }
  const filled = { ...section, settings } as StorefrontSection;
  return STOREFRONT_SECTION_REGISTRY[section.type].schema.safeParse(filled).success ? filled : section;
}

/** A template's document with the store's content in its sections and words in its bars. */
export function templateWithContent(id: StorefrontTemplateId): StorefrontThemeDocument {
  const theme = storefrontTemplateTheme(id);
  theme.pages.home = theme.pages.home.map(filledSection);
  if (theme.blocks.topBar.variant !== "none") theme.blocks.topBar = { ...theme.blocks.topBar, settings: { ...theme.blocks.topBar.settings, ...ANNOUNCEMENT } } as typeof theme.blocks.topBar;
  theme.blocks.footer = { ...theme.blocks.footer, settings: { ...theme.blocks.footer.settings, ...FOOTER_WORDS } } as typeof theme.blocks.footer;
  return theme;
}

/** The default theme (Market) with content: the base every non-template entry varies. */
export function baseTheme(): StorefrontThemeDocument {
  const theme = templateWithContent("market");
  theme.pages.home = HOME_SHOWCASE();
  return theme;
}

function withHome(theme: StorefrontThemeDocument, home: StorefrontSection[]): StorefrontThemeDocument {
  const next = clone(theme);
  next.pages.home = home;
  return next;
}

/** The looks drawn with an electronics product; the others with clothes. */
const TECH_LOOKS = new Set<string>(["market"]);

// ─── Families ─────────────────────────────────────────────────────────────

function templateEntries(): GalleryEntry[] {
  const pages: Array<{ page: GalleryPage; label: string }> = [
    { page: "home", label: "home" },
    { page: "product", label: "product" },
    { page: "category", label: "category" },
    { page: "cart", label: "cart" },
    { page: "page", label: "cms page" },
  ];
  return STOREFRONT_TEMPLATE_IDS.flatMap((template) =>
    pages.map(({ page, label }) => ({
      id: entryId("template", template, label),
      family: `template:${template}`,
      title: `Template ${template}, ${label}`,
      page,
      theme: templateWithContent(template),
      focus: WHOLE_PAGE,
      scenario: { product: TECH_LOOKS.has(template) ? "electronics" : "fashion", logo: true },
    })),
  );
}

/** The look each shop starts with. */
const SHOP_LOOKS: Record<GalleryShop, StorefrontTemplateId | typeof NOOR_ID> = { electronics: "market", grocery: "daily", kitchen: "simple", clothes: "boutique", home: NOOR_ID, honey: "one-product", new: "simple" };

/** Every kind of shop in the look made for it, on the pages a buyer finds things by, in both languages. */
function shopEntries(): GalleryEntry[] {
  const pages: GalleryPage[] = ["home", "category", "search"];
  return GALLERY_SHOPS.flatMap((shop) => pages.flatMap((page) => (["en", "bn"] as const).map((language) => {
    const look = SHOP_LOOKS[shop];
    const theme = look === NOOR_ID ? noorTheme(storefrontTemplateTheme("boutique")) : storefrontTemplateTheme(look);
    theme.blocks.footer = { ...theme.blocks.footer, settings: { ...theme.blocks.footer.settings, about: shopTagline(shop) } } as typeof theme.blocks.footer;
    return {
      id: entryId("shop", shop, page, ...(language === "bn" ? ["bn"] : [])), family: `shop:${shop}`, title: `The ${shop} shop, ${page}, ${language}`, page, theme, focus: WHOLE_PAGE,
      scenario: { shop, ...(language === "bn" ? { locale: "bn" as const } : {}), ...(look === NOOR_ID ? { noor: "active" as const } : {}) },
    };
  })));
}

/** Every theme in a shop with nothing in it yet, and in one with three things and no photos: no theme may look like an unfinished form there. */
function youngShopEntries(): GalleryEntry[] {
  const themes = [
    ...STOREFRONT_TEMPLATE_IDS.map((id) => ({ id: id as string, theme: storefrontTemplateTheme(id), noor: undefined })),
    { id: "showroom", theme: noorTheme(storefrontTemplateTheme("boutique")), noor: "active" as const },
  ];
  const pages: Array<{ page: GalleryPage; catalogSize: 0 | 3 }> = [
    { page: "home", catalogSize: 0 }, { page: "search", catalogSize: 0 },
    { page: "home", catalogSize: 3 }, { page: "search", catalogSize: 3 }, { page: "product", catalogSize: 3 },
  ];
  return themes.flatMap(({ id, theme, noor }) => pages.map(({ page, catalogSize }) => ({
    id: entryId("young", id, catalogSize ? "three" : "empty", page),
    family: `young:${id}`,
    title: `${id}: ${catalogSize ? "three things without photos" : "nothing in the shop yet"}, ${page}`,
    page,
    theme: clone(theme),
    focus: WHOLE_PAGE,
    scenario: { young: true as const, catalogSize, ...(page === "product" ? { product: "no-image" as const } : {}), ...(noor ? { noor } : {}) },
  })));
}

/** Public product identities and same-origin images survive the post-paint availability check. */
export const recentStorage = () => ({ "scalius:recently-viewed:v2": JSON.stringify([1, 3, 14].map((index) => {
  const product = cardProduct(index);
  return { id: product.id, slug: product.slug, name: product.name, image: product.imageUrl ? new URL(product.imageUrl).pathname : null };
})) });

/** Every closed choice and content alternative of a section type, over its fixture content. */
export function sectionVariants(type: StorefrontSectionType): Array<{ label: string; settings: Record<string, unknown> }> {
  const spec = STOREFRONT_SECTION_REGISTRY[type];
  const base = contentSection(type, "gallery").settings as Record<string, unknown>;
  const variants = settingVariants(spec.settings as SettingsSchema, base);
  for (const [name, alternative] of Object.entries(SECTION_CONTENT[type].alternatives ?? {})) {
    const settings = { ...base, ...alternative };
    if (spec.settings.safeParse(settings).success) variants.push({ label: name, settings });
  }
  return variants;
}

function sectionEntries(): GalleryEntry[] {
  const entries: GalleryEntry[] = [];
  for (const type of STOREFRONT_SECTION_TYPES) {
    const variants = sectionVariants(type);
    for (const variant of variants) {
      const section = { ...storefrontSectionDefault(type, "gallery"), settings: variant.settings } as StorefrontSection;
      // Banners in a row need a neighbour with the same layout to share it.
      const home = type === "banner" && ["two-up", "four-up"].includes(String((variant.settings as Record<string, unknown>).layout))
        ? [section, { ...section, id: "gallery-2" } as StorefrontSection]
        : [section];
      entries.push({
        id: entryId("section", type, variant.label),
        family: `section:${type}`,
        title: `${type}, ${variant.label}`,
        page: "home",
        theme: withHome(baseTheme(), home),
        focus: type === "recently_viewed" ? { include: ['[data-recently-viewed]:not([hidden]) [data-recently-viewed-id="prod_1"]'] } : sectionFocus("gallery"),
        scenario: type === "recently_viewed" ? { storage: recentStorage() } : {},
      });
    }
  }
  return entries;
}

/** Settings a block variant shows its content with (the bars' words, the footer's). */
function blockContent(slot: StorefrontBlockSlot, settings: Record<string, unknown>): Record<string, unknown> {
  if (slot === "topBar" && "text" in settings) return { ...settings, ...ANNOUNCEMENT };
  if (slot === "footer") return { ...settings, ...FOOTER_WORDS };
  return settings;
}

const SLOT_PAGE: Record<StorefrontBlockSlot, { page: GalleryPage; focus: GalleryFocus; interact?: GalleryInteraction[] }> = {
  topBar: { page: "home", focus: CHROME },
  header: { page: "home", focus: CHROME },
  desktopNav: { page: "home", focus: CHROME },
  mobileNav: { page: "home", focus: CHROME, interact: [OPEN_MENU] },
  card: { page: "category", focus: MAIN },
  listing: { page: "category", focus: MAIN },
  gallery: { page: "product", focus: MAIN },
  buyBox: { page: "product", focus: MAIN },
  footer: { page: "home", focus: FOOTER },
};

export function withBlock(theme: StorefrontThemeDocument, slot: StorefrontBlockSlot, value: { variant: string; settings: Record<string, unknown> }): StorefrontThemeDocument {
  const next = clone(theme);
  const blocks = next.blocks as unknown as Record<string, unknown> & { listing: { layout: unknown }; product: { gallery: unknown; buyBox: unknown } };
  if (slot === "listing") blocks.listing.layout = value;
  else if (slot === "gallery") blocks.product.gallery = value;
  else if (slot === "buyBox") blocks.product.buyBox = value;
  else blocks[slot] = value;
  // A variant that needs another block's variant (`quick-grid` needs the quick-add card) gets it.
  for (const condition of storefrontVariantSpec(slot, value.variant).requires) {
    if ("block" in condition && condition.variants.length > 0) {
      blocks[condition.block] = storefrontBlockDefault(condition.block as StorefrontBlockSlot, condition.variants[0]!);
    }
  }
  return next;
}

function blockEntries(): GalleryEntry[] {
  const entries: GalleryEntry[] = [];
  for (const slot of Object.keys(STOREFRONT_BLOCK_REGISTRY) as StorefrontBlockSlot[]) {
    for (const variant of Object.keys(STOREFRONT_BLOCK_REGISTRY[slot])) {
      const spec = storefrontVariantSpec(slot, variant);
      const base = blockContent(slot, storefrontBlockDefault(slot, variant).settings);
      const { page, focus, interact } = SLOT_PAGE[slot];
      for (const setting of settingVariants(spec.settings, base)) {
        entries.push({
          id: entryId("block", slot, variant, setting.label),
          family: `block:${slot}`,
          title: `${slot} ${variant}${setting.label === "default" ? "" : `, ${setting.label}`}`,
          page,
          theme: withBlock(baseTheme(), slot, { variant, settings: setting.settings }),
          focus,
          scenario: { product: slot === "buyBox" && variant === "spec" ? "electronics" : "fashion" },
          ...(interact ? { interact } : {}),
        });
      }
    }
  }
  return entries;
}

/**
 * The product card's setting combinations: `blockEntries` varies one setting
 * at a time over the default, so these add every facts x action pair the
 * one-at-a-time entries do not reach (each on a category listing).
 */
function cardEntries(): GalleryEntry[] {
  const entries: GalleryEntry[] = [];
  for (const facts of STOREFRONT_CARD_FACTS) {
    for (const action of STOREFRONT_CARD_ACTIONS) {
      if (facts === "none" || action === "none") continue;
      const settings = { ...storefrontBlockDefault("card", "standard").settings, facts, action };
      entries.push({
        id: cardEntryId(facts, action),
        family: "block:card",
        title: `card standard, facts=${facts}, action=${action}`,
        page: "category",
        theme: withBlock(baseTheme(), "card", { variant: "standard", settings }),
        focus: MAIN,
        scenario: { product: facts === "key-specs" ? "electronics" : "fashion" },
      });
    }
  }
  return entries;
}

/** The entry that shows a card setting combination (the default and one-setting ones come from `blockEntries`). */
export function cardEntryId(facts: string, action: string): string {
  if (facts === "none" && action === "none") return entryId("block", "card", "standard", "default");
  if (facts === "none") return entryId("block", "card", "standard", `action=${action}`);
  if (action === "none") return entryId("block", "card", "standard", `facts=${facts}`);
  return entryId("block", "card", "standard", `facts=${facts}`, `action=${action}`);
}

function listingEntries(): GalleryEntry[] {
  const listingSchema = (storefrontThemeBlocksSchema as unknown as { shape: { listing: SettingsSchema } }).shape.listing;
  const base = baseTheme();
  const entries: GalleryEntry[] = [];
  for (const { path, values } of settingChoices(listingSchema)) {
    if (path.startsWith("layout.")) continue;
    for (const value of values) {
      const listing = settingWith(base.blocks.listing, path, value);
      if (JSON.stringify(listing) === JSON.stringify(base.blocks.listing) || !listingSchema.safeParse(listing).success) continue;
      const theme = clone(base);
      theme.blocks.listing = listing;
      entries.push({
        id: entryId("listing", `${path}=${String(value)}`),
        family: "listing",
        title: `Listing ${path} = ${String(value)}`,
        page: path === "searchLayout" ? "search" : "category",
        theme,
        focus: MAIN,
        scenario: {},
      });
    }
  }
  const toolbars: Array<[string, string[]]> = [["all", Object.keys(STOREFRONT_LISTING_TOOLBAR)], ["none", []]];
  for (const [label, toolbar] of toolbars) {
    const theme = clone(base);
    theme.blocks.listing = { ...theme.blocks.listing, toolbar: toolbar as typeof theme.blocks.listing.toolbar };
    entries.push({ id: entryId("listing", `toolbar=${label}`), family: "listing", title: `Listing toolbar: ${label}`, page: "category", theme, focus: MAIN, scenario: {} });
  }
  // A bar of filter dropdowns on phones, in the store's own listing and in a
  // third-party listing skin's `<Filters />`: products start on the first
  // screen (a skin's inline form once took about 450px at 320px).
  const barTheme = clone(base);
  barTheme.blocks.listing = { ...barTheme.blocks.listing, filters: { ...barTheme.blocks.listing.filters, style: "bar-dropdowns", openByDefault: false } };
  entries.push({
    id: "listing-filters-bar-phone", family: "listing", title: "Listing filters: a bar of dropdowns on phones", page: "category",
    theme: barTheme, focus: MAIN, scenario: {}, widths: [320, 390],
    interact: [{ expectAboveFold: ".product-grid-frame .product-card", fold: 568 }],
  });
  const skinTheme = clone(barTheme);
  skinTheme.apps = { ...skinTheme.apps, skins: { ...skinTheme.apps?.skins, listing_main: { app: "gallery.listing/gallery_listing", values: {} } } };
  entries.push({
    id: "listing-skin-filters-bar-phone", family: "listing", title: "A listing skin's filters: a bar of dropdowns on phones", page: "category",
    theme: skinTheme, focus: MAIN, scenario: { listingApp: true }, widths: [320, 390],
    interact: [
      { expectSameRow: ['[data-sx-embed="filters"] .catalog-facet:first-of-type > summary', '[data-sx-embed="filters"] .catalog-facet:nth-of-type(2) > summary'] },
      // A short phone's first screen (iPhone SE, 568px).
      { expectAboveFold: ".gallery-listing-results > li", fold: 568 },
    ],
  });
  // Its open dropdown on a phone: a modal sheet whose rows reach the apply bar, with no gap showing the listing through.
  entries.push({
    id: "listing-skin-filters-sheet-phone", family: "listing", title: "A listing skin's filter dropdown as a phone sheet", page: "category",
    theme: skinTheme, focus: MAIN, scenario: { listingApp: true }, widths: [320, 360, 390],
    interact: [
      { click: '[data-sx-embed="filters"] .catalog-facet:first-of-type > summary', expectVisible: '[data-sx-embed="filters"] .catalog-facet[open] > .catalog-facet-body', maxWidth: 1024 },
      { expectTouching: ['[data-sx-embed="filters"] .catalog-facet[open] > .catalog-facet-body', '[data-sx-embed="filters"] [data-catalog-apply-bar]'], maxWidth: 1024 },
    ],
  });
  for (const listing of ["empty", "small"] as const) {
    entries.push({ id: entryId("listing", `results=${listing}`), family: "listing", title: `Listing with ${listing} results`, page: listing === "empty" ? "search" : "category", theme: clone(base), focus: MAIN, scenario: { listing } });
  }
  for (const page of ["collection", "brand", "search"] as const) {
    entries.push({ id: entryId("listing", `page=${page}`), family: "listing", title: `Listing page: ${page}`, page, theme: clone(base), focus: MAIN, scenario: {} });
  }
  return entries;
}

function navigationEntries(): GalleryEntry[] {
  const base = baseTheme();
  const entries: GalleryEntry[] = [];
  for (const variant of settingVariants(storefrontNavigationSchema, base.blocks.navigation)) {
    const theme = clone(base);
    theme.blocks.navigation = variant.settings;
    entries.push({ id: entryId("navigation", variant.label), family: "block:navigation", title: `Navigation ${variant.label}`, page: "home", theme, focus: CHROME, scenario: {} });
  }
  const theme = clone(base);
  theme.blocks.navigation = { ...theme.blocks.navigation, maxTopItems: 18, linkBudget: 150 };
  entries.push({ id: entryId("navigation", "largest-budget"), family: "block:navigation", title: "Navigation, 18 top items and 150 links", page: "home", theme, focus: CHROME, scenario: {} });
  return entries;
}

/** Cardinality is data, not a bigger section limit or a separate renderer. */
function catalogEntries(): GalleryEntry[] {
  const theme = withHome(baseTheme(), [
    contentSection("product_rail", "catalog-rail", { limit: 24 }),
    contentSection("product_grid", "catalog-grid", { columns: 6, rows: 6 }),
    contentSection("product_tabs", "catalog-tabs", { limit: 12 }),
    contentSection("collections", "catalog-collections"),
    contentSection("endless_grid", "catalog-endless", { pageSize: 24 }),
  ]);
  const banglaLoadMore = clone(theme);
  banglaLoadMore.blocks.listing.paging = "load-more";
  return [
    ...([0, 1, 200] as const).flatMap((catalogSize) => (["home", "search"] as const).map((page) => ({
      id: entryId("catalog", String(catalogSize), page),
      family: "catalog:cardinality",
      title: `${catalogSize} products: ${page}`,
      page,
      theme: clone(theme),
      focus: MAIN,
      scenario: { catalogSize },
    }))),
    {
      id: entryId("catalog", "200", "home", "load-more", "bn"),
      family: "catalog:cardinality",
      title: "200 products: Bangla home with load-more listing",
      page: "home",
      theme: banglaLoadMore,
      focus: MAIN,
      scenario: { catalogSize: 200, locale: "bn" },
    },
    {
      id: entryId("catalog", "missing-section-media"),
      family: "catalog:missing-media",
      title: "Configured section images are missing",
      page: "home",
      theme: withHome(baseTheme(), [
        contentSection("hero", "missing-hero"),
        contentSection("banner", "missing-banner"),
        contentSection("banner_mosaic", "missing-mosaic"),
        contentSection("lookbook", "missing-lookbook"),
      ]),
      focus: MAIN,
      scenario: { catalogSize: 1, missingSectionMedia: true },
    },
  ];
}

function productEntries(): GalleryEntry[] {
  const base = baseTheme();
  const entries: GalleryEntry[] = [];
  const modules = Object.keys(STOREFRONT_PRODUCT_MODULES) as Array<keyof typeof STOREFRONT_PRODUCT_MODULES>;
  for (const module of modules) {
    const theme = clone(base);
    theme.blocks.product = { ...theme.blocks.product, below: [module] };
    entries.push({ id: entryId("product", "module", module), family: "product:module", title: `Product module ${module}`, page: "product", theme, focus: module === "content_blocks" ? { include: ["[data-product-content-blocks] [data-content-block]"] } : MAIN, scenario: { product: "electronics", productContent: module === "content_blocks" } });
  }
  const all = clone(base);
  all.blocks.product = { ...all.blocks.product, below: modules };
  entries.push({ id: entryId("product", "module", "all"), family: "product:module", title: "Every product module", page: "product", theme: all, focus: MAIN, scenario: { product: "electronics", productContent: true } });
  for (const [position, values] of Object.entries(STOREFRONT_PRODUCT_STICKY)) {
    for (const value of values) {
      const theme = clone(base);
      theme.blocks.product = { ...theme.blocks.product, sticky: { ...theme.blocks.product.sticky, [position]: value } };
      entries.push({ id: entryId("product", "sticky", `${position}=${value}`), family: "product:sticky", title: `Product sticky ${position} = ${value}`, page: "product", theme, focus: WHOLE_PAGE, scenario: { product: "fashion" } });
    }
  }
  for (const product of ["fashion", "electronics", "sold-out", "no-image", "bangla", "simple", "one-image"] as const) {
    entries.push({ id: entryId("product", "state", product), family: "product:state", title: `Product page, ${product}`, page: "product", theme: clone(base), focus: product === "one-image" ? { include: ["[data-product-gallery] img[data-mobile-main-image], [data-product-gallery] img[data-desktop-main-image]"] } : MAIN, scenario: { product, ...(product === "bangla" ? { locale: "bn" as const } : {}) } });
  }
  const content = clone(base);
  content.blocks.product.below = ["description", "content_blocks", "reviews"];
  entries.push({ id: "product-content-blocks", family: "product:state", title: "Authored body content and FAQ", page: "product", theme: content, focus: { include: ["[data-product-content-blocks] [data-content-block]"] }, scenario: { product: "fashion", productContent: true } });
  for (const locale of [undefined, "ar"] as const) {
    const theme = clone(base);
    theme.blocks.product.sticky = { phone: "buy-bar", desktop: "none" };
    entries.push({ id: locale ? "product-tabs-dense-rtl" : "product-tabs-dense", family: "product:state", title: `Dense detail tabs, ${locale ? "RTL" : "LTR"}`, page: "product", theme, focus: { include: ["[data-product-details-tabs] #tab-nav"] }, scenario: { product: "fashion", productInfo: "dense-tabs", ...(locale ? { locale } : {}) } });
  }
  const recent = clone(base);
  recent.pages.home = [contentSection("recently_viewed", "recent")];
  entries.push({ id: "home-recently-viewed", family: "product:state", title: "Remembered public products", page: "home", theme: recent, focus: { include: ['[data-recently-viewed]:not([hidden]) [data-recently-viewed-id="prod_1"]'] }, scenario: { storage: recentStorage() } });
  return entries;
}

function tokenEntries(): GalleryEntry[] {
  const base = baseTheme();
  base.pages.home = [
    contentSection("hero", "hero"),
    contentSection("category_tiles", "tiles"),
    contentSection("product_rail", "rail"),
    contentSection("banner", "banner"),
    contentSection("newsletter", "newsletter"),
  ];
  // Dark colours from the base's, so the colour-scheme variants (dark, system, the switch) are saveable themes.
  base.tokens.darkColors = storefrontDarkPalette(base.tokens.colors);
  const entries: GalleryEntry[] = [];
  for (const variant of settingVariants(storefrontThemeTokensSchema, base.tokens)) {
    if (variant.label === "default" || variant.label.startsWith("darkColors")) continue;
    const theme = clone(base);
    theme.tokens = variant.settings;
    entries.push({ id: entryId("token", variant.label), family: `token:${variant.label.split("=")[0]}`, title: `Token ${variant.label}`, page: "home", theme, focus: WHOLE_PAGE, scenario: {} });
  }
  for (const palette of STOREFRONT_THEME_PALETTE_KEYS) {
    for (const headerTone of ["light", "dark", "brand"] as const) {
      const theme = clone(base);
      theme.tokens = { ...theme.tokens, colors: { ...STOREFRONT_THEME_PALETTES[palette] }, headerTone };
      // A palette may not pass every pair with every header tone: such a document is not saveable.
      if (!storefrontThemeDocumentSchema.safeParse(theme).success) continue;
      entries.push({ id: entryId("palette", palette, `header=${headerTone}`), family: `palette:${palette}`, title: `Palette ${palette}, ${headerTone} header`, page: "home", theme, focus: WHOLE_PAGE, scenario: {} });
    }
  }
  return entries;
}

/** A saved cart with two lines, so the checkout steps (and the targets apps draw at) are visible. */
const GALLERY_CART = JSON.stringify({
  items: {
    "line:v3:prod_0:variant:var_0:p:none": { id: "prod_0", slug: "handwoven-jamdani-saree", name: "Handwoven Dhakai Jamdani Saree", price: 6500, quantity: 1, variantId: "var_0", propertiesHash: "none", options: [{ name: "Colour", label: "Bottle green" }] },
    "line:v3:prod_1:variant:var_1:p:none": { id: "prod_1", slug: "cotton-panjabi", name: "Cotton Panjabi", price: 1490, quantity: 2, variantId: "var_1", propertiesHash: "none" },
  },
});

function appEntries(): GalleryEntry[] {
  const base = baseTheme();
  return [
    { id: entryId("app", "buyer-ui"), family: "app:buyer-ui", title: "Buyer UI at the checkout targets (cart page)", page: "cart", theme: clone(base), focus: MAIN, scenario: { checkoutBuyerUi: true, storage: { "cart:v3": GALLERY_CART } } },
    {
      id: entryId("app", "address-autocomplete"),
      family: "app:address-autocomplete",
      title: "Address autocomplete: suggestions under the street line (cart page, United Kingdom)",
      page: "cart",
      theme: clone(base),
      focus: MAIN,
      scenario: { addressApp: true, storage: { "cart:v3": GALLERY_CART } },
      interact: [
        { select: "#checkout-country", value: "GB", expectVisible: "#checkout-shippingPostalCode" },
        { type: "#shippingAddress", text: "10 Down", expectVisible: '[id^="shippingAddress-suggestions-"] [role="option"]' },
      ],
    },
    // What apps let float, over a product page with the phone's buy bar and, but for the last, its tab bar.
    ...([["one", { buttons: 1 }], ["two", { buttons: 2 }], ["three", { buttons: 3 }], ["bar", { buttons: 3, more: true }], ["bangla", { buttons: 3, more: true }], ["no tabs", { buttons: 1, more: true }]] as const).map(([name, floats]) => {
      const theme = clone(base);
      if (name !== "no tabs") theme.blocks.mobileNav = { variant: "bottom-tabs", settings: { tabs: [{ kind: "home" }, { kind: "categories" }, { kind: "account" }], drawer: "accordion" } };
      theme.blocks.product = { ...theme.blocks.product, sticky: { ...theme.blocks.product.sticky, phone: "buy-bar" } };
      return { id: entryId("app", "floats", name), family: "app:floats", title: `Apps float over the page: ${name}`, page: "product" as const, theme, focus: WHOLE_PAGE, scenario: { product: "fashion" as const, floats, ...(name === "bangla" ? { locale: "bn" as const } : {}) } };
    }),
  ];
}

function pageEntries(): GalleryEntry[] {
  const base = baseTheme();
  const templated = clone(base);
  const around = (id: string, heading: string): StorefrontSection => contentSection("editorial", id, { layout: "rich-text", heading, body: "Free delivery inside Dhaka on orders over ৳3,000. Cash on delivery everywhere." });
  for (const kind of STOREFRONT_PAGE_TEMPLATES) {
    templated.pages.templates[kind] = { sections: [around(`${kind}-above`, "Before the page"), contentSection("product_rail", `${kind}-rail`, { title: "You may also like" })], main: 1 };
  }
  const landing = clone(base);
  landing.pages.landing = {
    "eid-sale": {
      title: "Eid sale 2026",
      description: "Up to 40% off sarees, panjabi and phones until Chand Raat.",
      sections: [contentSection("hero", "landing-hero"), contentSection("deal_block", "landing-deal"), contentSection("faq", "landing-faq")],
    },
  };
  const productHome = clone(base);
  return [
    { id: entryId("page", "cart"), family: "page:cart", title: "Cart page (empty cart)", page: "cart", theme: clone(base), focus: MAIN, scenario: {} },
    // The cart lives in the browser: seeded lines put the lines, totals, delivery picker and checkout form in front of the audit.
    ...(["one", "three", "ten", "sold-out"] as const).map((cart) => ({
      id: entryId("page", "cart", cart),
      family: "page:cart",
      title: `Cart page (${cart === "one" ? "1 line" : cart === "three" ? "3 lines" : cart === "ten" ? "10 lines" : "a sold-out line"})`,
      page: "cart" as const,
      theme: clone(base),
      focus: MAIN,
      scenario: { cart },
    })),
    { id: entryId("page", "cart", "bangla"), family: "page:cart", title: "Cart page (Bangla store, 3 lines)", page: "cart", theme: clone(base), focus: MAIN, scenario: { locale: "bn", product: "bangla", cart: "bangla" } },
    { id: entryId("page", "cms"), family: "page:cms", title: "CMS page", page: "page", theme: clone(base), focus: MAIN, scenario: {} },
    { id: entryId("page", "landing"), family: "page:landing", title: "Landing page with sections", page: "landing", theme: landing, focus: MAIN, scenario: {} },
    { id: entryId("page", "logo"), family: "page:home", title: "Home with the merchant's logo", page: "home", theme: productHome, focus: CHROME, scenario: { logo: true } },
    ...(["product", "category", "page"] as const).map((page) => ({
      id: entryId("page", "template-sections", page),
      family: "page:template-sections",
      title: `Template sections around the ${page} page`,
      page,
      theme: templated,
      focus: MAIN,
      scenario: { product: "fashion" as const },
    })),
  ];
}

/**
 * The buyer's private pages in every choice of their blocks: the cart page
 * itself (with lines), and the checkout, receipt and account as the theme
 * editor previews them, on its sample pages (fixed sample orders).
 */
function privatePageEntries(): GalleryEntry[] {
  const base = baseTheme();
  const withBlocks = (blocks: Partial<StorefrontThemeDocument["blocks"]>) => {
    const theme = clone(base);
    theme.blocks = { ...theme.blocks, ...blocks } as StorefrontThemeDocument["blocks"];
    return theme;
  };
  // The cart page in each of the dashboard's ready-made arrangements (privatePages).
  const entries: GalleryEntry[] = PRIVATE_CART_PRESETS.map((preset) => {
    const theme = clone(base);
    const arrangement = privateCartPresetArrangement(preset);
    if (arrangement) theme.privatePages = { ...theme.privatePages, pages: { ...theme.privatePages.pages, cart: arrangement } };
    return {
      id: entryId("private", "cart", `summary=${preset}`),
      family: "private:cart",
      title: `Cart page, the cart ${preset === "side" ? "beside" : "above"} the form`,
      page: "cart" as const,
      theme,
      focus: MAIN,
      scenario: { cart: "three" as const },
    };
  });
  for (const summary of STOREFRONT_PRIVATE_SUMMARY_PLACEMENTS) {
    for (const paymentChoices of STOREFRONT_PAYMENT_CHOICE_STYLES) {
      entries.push({
        id: entryId("private", "checkout", `summary=${summary}`, `payment=${paymentChoices}`),
        family: "private:checkout",
        title: `Payment step (sample), summary ${summary}, payment ${paymentChoices}`,
        page: "sample-checkout",
        theme: withBlocks({ checkout: { summary, paymentChoices } }),
        focus: { include: ["#checkoutPageRoot"] },
        scenario: {},
      });
    }
  }
  entries.push({
    id: entryId("private", "checkout", "bangla"),
    family: "private:checkout",
    title: "Payment step (sample), Bangla store, tiles",
    page: "sample-checkout",
    theme: withBlocks({ checkout: { summary: "side", paymentChoices: "tiles" } }),
    focus: { include: ["#checkoutPageRoot"] },
    scenario: { locale: "bn" },
  });
  for (const layout of STOREFRONT_RECEIPT_LAYOUTS) {
    for (const sections of [["order", "delivery", "items"], ["items", "order", "delivery"], ["order", "items", "delivery"]] as const) {
      entries.push({
        id: entryId("private", "receipt", `layout=${layout}`, sections.join("-")),
        family: "private:receipt",
        title: `Order confirmation (sample), ${layout}, ${sections.join(", ")}`,
        page: "sample-receipt",
        theme: withBlocks({ receipt: { layout, sections: [...sections] } }),
        focus: MAIN,
        scenario: {},
      });
    }
  }
  for (const navigation of STOREFRONT_ACCOUNT_NAVIGATION_STYLES) {
    entries.push({
      id: entryId("private", "account", `navigation=${navigation}`),
      family: "private:account",
      title: `Customer account (sample), ${navigation}`,
      page: "sample-account",
      theme: withBlocks({ account: { navigation } }),
      focus: MAIN,
      scenario: {},
    });
  }
  return entries;
}

/** Paying a part now or with a kept card: from the cart to the order after it, in English in the store's own look and in Bangla in Noor's. */
function payingEntries(): GalleryEntry[] {
  const pages = {
    cart: ["deposit", "advance"], "paying-checkout": ["deposit", "advance", "keeps", "keeps-deposit"],
    "paying-pay": ["deposit", "advance", "keeps", "keeps-deposit"], "paying-receipt": ["deposit"], "paying-account-order": ["deposit"],
  } as const satisfies Partial<Record<GalleryPage, readonly GalleryPaying[]>>;
  const themes = { store: baseTheme(), noor: noorTheme(baseTheme()) };
  return (Object.entries(pages) as Array<[keyof typeof pages, readonly GalleryPaying[]]>).flatMap(([page, cases]) => cases.flatMap((paying) => ([["en", "store"], ["bn", "noor"]] as const).map(([language, look]) => {
    const theme = clone(themes[look]);
    // Both schemes: the audit draws the light one, `prefers-color-scheme: dark` the other.
    theme.tokens = { ...theme.tokens, colorScheme: "system", darkColors: theme.tokens.darkColors ?? storefrontDarkPalette(theme.tokens.colors) };
    return {
      id: entryId("paying", page.replace("paying-", ""), paying, language, look), family: `paying:${page.replace("paying-", "")}`, title: `Paying (${paying}), ${page}, ${language}, ${look}`, page, theme, focus: MAIN,
      scenario: { paying, delivering: true, ...(page === "cart" ? { cart: language === "bn" ? "bangla" as const : "three" as const } : {}), ...(language === "bn" ? { locale: "bn" as const, product: "bangla" as const } : {}), ...(look === "noor" ? { noor: "active" as const, menu: "compact" as const } : {}) },
    };
  })));
}

function localeEntries(): GalleryEntry[] {
  const base = baseTheme();
  const rtl = clone(base);
  rtl.pages.home = [contentSection("hero", "hero", { slides: [{ image: "banner-eid", focalPoint: { x: 50, y: 50 }, alt: ARABIC_TEXT, heading: ARABIC_TEXT, buttonLabel: "تسوق الآن", link: "/collections/col-eid" }] }), contentSection("category_tiles", "tiles"), contentSection("product_rail", "rail"), contentSection("faq", "faq")];
  const bangla = clone(base);
  bangla.pages.home = [contentSection("hero", "hero", { slides: [{ image: "banner-boishakh", focalPoint: { x: 50, y: 50 }, alt: BANGLA_LONG, heading: BANGLA_LONG, buttonLabel: "এখনই কিনুন", link: "/collections/col-bangla" }] }), contentSection("category_tiles", "tiles"), contentSection("product_rail", "rail"), contentSection("newsletter", "newsletter")];
  const pages: GalleryPage[] = ["home", "product", "category", "cart"];
  return pages.flatMap((page) => [
    { id: entryId("locale", "bn", page), family: "locale:bn", title: `Bangla store, ${page}`, page, theme: bangla, focus: WHOLE_PAGE, scenario: { locale: "bn" as const, product: "bangla" as const } },
    { id: entryId("locale", "ar-rtl", page), family: "locale:rtl", title: `Arabic (RTL) presence, ${page}`, page, theme: rtl, focus: WHOLE_PAGE, scenario: { locale: "ar" as const, product: "fashion" as const } },
  ]);
}

/** Cross the real extension/core boundary: header, cards, overlays and core checkout embeds. */
function noorSectionEntries(): GalleryEntry[] {
  const entries: GalleryEntry[] = [];
  const add = (type: keyof typeof NOOR_SECTION_FIXTURES, variant: string, values: import("@scalius/shared/plugins/settings-schema").PluginSettingValues, rtl = false) => {
    const id = entryId("noor-section", type, variant);
    const theme = noorTheme(baseTheme());
    theme.pages.home = [{ id, type: "app", version: 1, settings: { app: `${NOOR_ID}/${type}`, values } }];
    const scope = `[data-section-id="${id}"]`;
    const entry: GalleryEntry = {
      id, family: `noor-section:${type}`, title: `Noor ${type}: ${variant}`, page: "home", theme,
      focus: { include: [`${scope} ${NOOR_SECTION_FIXTURES[type].subject}`] },
      scenario: { noor: "active", menu: "compact", ...(rtl ? { locale: "ar" } : {}) },
    };
    entries.push(entry);
  };
  for (const [type, fixture] of Object.entries(NOOR_SECTION_FIXTURES)) add(type as keyof typeof NOOR_SECTION_FIXTURES, "default", structuredClone(fixture.values));
  for (const { type, max } of NOOR_REPEATED_FIXTURES) {
    add(type, "one", repeatedNoorValues(type, 1));
    add(type, "crowded", repeatedNoorValues(type, max));
    if (type === "testimonials") add(type, "rtl", repeatedNoorValues(type, max, true), true);
  }
  return entries;
}

function noorEntries(): GalleryEntry[] {
  const base = noorTheme(baseTheme());
  base.blocks.product = {
    ...base.blocks.product,
    below: ["description", "spec_table", "reviews", "related"],
    sticky: { phone: "buy-bar", desktop: "product-bar" },
  };
  const product = (id: string, title: string, values: StorefrontSkinRef["values"] = {}, scenario: GalleryScenario = {}): GalleryEntry => {
    const theme = clone(base);
    theme.apps ??= {};
    theme.apps.skins ??= {};
    theme.apps.skins.header = { app: `${NOOR_ID}/noor_header`, values: { ...theme.apps.skins.header?.values, ...values } };
    return { id, family: "integration:noor", title, page: "product", theme, focus: WHOLE_PAGE, scenario: { noor: "active", product: "fashion", productInfo: "tabs", menu: "compact", ...scenario } };
  };
  const quiet = product("noor-product-quiet", "Noor header without an announcement", { announcements: [] });
  quiet.theme.blocks.topBar = storefrontBlockDefault("topBar", "none") as typeof quiet.theme.blocks.topBar;
  const entries = [
    // Its breadcrumbs once reached 345 px at 320: a long title shortens inside the column.
    { ...product("noor-product", "Noor centered sticky header + core product tabs and section navigation"), widths: [320] },
    product("noor-product-static", "Noor non-sticky header + core product navigation", { sticky: false }),
    quiet,
    product("noor-product-start", "Noor start-aligned header", { layout: "start" }),
    product("noor-product-dense", "Noor with the full 1,000+ link menu and many detail tabs", {}, { menu: undefined, productInfo: "dense-tabs" }),
    product("noor-product-missing", "Inactive Noor slots fall back to the core theme", {}, { noor: "missing" }),
    product("noor-product-bn", "Noor + dense Bangla product and core navigation", {}, { locale: "bn", product: "bangla" }),
    product("noor-product-rtl", "Noor + RTL presence and core product navigation", {}, { locale: "ar" }),
  ];
  const menu = product("noor-menu", "Noor mobile drawer over a core product page");
  menu.interact = [{ click: 'button[popovertarget="noor-drawer"]:not([popovertargetaction])', maxWidth: 1024, expectVisible: "#noor-drawer:popover-open" }];
  entries.push(menu);
  const search = product("noor-search", "Noor's search control opens the store's live search over a core product page");
  search.interact = [{ click: ".noor-header [data-search-open]:visible", expectVisible: '[role="dialog"][aria-label="Search catalogue"]' }];
  entries.push(search);
  // Keep the same tokens and product composition, changing only the skins.
  const core = product("noor-product-core", "Core header + the same product tabs and navigation");
  core.theme.apps = {};
  core.scenario.noor = undefined;
  entries.push(core);
  const menuRow = { ...core, id: "core-product-menu-row", title: "Core desktop sticky menu row + product section navigation", theme: clone(core.theme) };
  menuRow.theme.blocks.desktopNav = storefrontBlockDefault("desktopNav", "sticky-category-bar") as typeof menuRow.theme.blocks.desktopNav;
  entries.push(menuRow);
  const buyBar = product("noor-product-buybar", "Noor sticky header + core desktop product buy bar");
  buyBar.theme.blocks.product.sticky.desktop = "product-bar";
  entries.push(buyBar);
  const tabs = product("noor-product-tabs", "Noor sticky header + standalone core detail tabs", {}, { productInfo: "dense-tabs" });
  tabs.theme.blocks.product.sticky = { phone: "buy-bar", desktop: "none" };
  entries.push(tabs);
  const home = clone(base);
  home.apps!.skins!.header!.values.transparent_home = true;
  // The template's hero (Noor's hero skin of the store's hero) with the fixture's photos.
  const templateHero = home.pages.home[0]!;
  home.pages.home[0] = { ...contentSection("hero", templateHero.id), ...("skin" in templateHero ? { skin: templateHero.skin } : {}) } as StorefrontSection;
  const homeEntry: GalleryEntry = { id: "noor-home", family: "integration:noor", title: "Noor transparent header over the first image hero", page: "home", theme: home, focus: WHOLE_PAGE, scenario: { noor: "active", menu: "compact" } };
  entries.push(homeEntry);
  const textFirst = { ...homeEntry, id: "noor-home-text", title: "Noor transparent setting with a text section first", theme: clone(home) };
  textFirst.theme.pages.home.unshift(contentSection("editorial", "intro"));
  entries.push(textFirst);
  const noImage = { ...homeEntry, id: "noor-home-no-image", title: "Noor transparent setting with an image-less hero", theme: clone(home) };
  const hero = noImage.theme.pages.home[0]!;
  if (hero.type === "hero") hero.settings = { ...hero.settings, slides: [] };
  entries.push(noImage);
  // Noor's skins of the store's own sections, over the fixture content of each.
  const skinned = clone(base);
  skinned.pages.home = ([
    ["hero", "noor_hero"], ["product_tabs", "noor_products_tabs"], ["product_grid", "noor_products_grid"], ["product_rail", "noor_products_rail"],
    ["category_tiles", "noor_tiles_categories"], ["shop_by", "noor_tiles_cards"], ["banner_mosaic", "noor_promo_tiles"], ["lookbook", "noor_look"],
    ["deal_block", "noor_sale"], ["usp_strip", "noor_promises"], ["editorial", "noor_story"], ["seo_text", "noor_text"], ["faq", "noor_faq"], ["newsletter", "noor_signup"], ["specifications", "noor_specifications"],
  ] as const).map(([type, skin]) => ({ ...contentSection(type, `skin-${type}`), skin: { app: `${NOOR_ID}/${skin}`, values: {} } }) as StorefrontSection);
  entries.push({ id: "noor-section-skins", family: "integration:noor", title: "Noor skins of the store's own sections", page: "home", theme: skinned, focus: WHOLE_PAGE, scenario: { noor: "active", menu: "compact" } });
  // Noor's lookbook with points at every edge of its photo and long words: each card must show whole, with its link.
  const edgeSpot = (x: number, y: number) => ({ x, y, title: `Handwoven jamdani saree with a long name (${x}, ${y})`, text: "Soft cotton, woven by hand in Narayanganj over three weeks.", link: "/products/jamdani-saree" });
  const edges = clone(base);
  edges.pages.home = [{ ...contentSection("lookbook", "look-edges"), skin: { app: `${NOOR_ID}/noor_look`, values: {
    hotspots: [edgeSpot(4, 50), edgeSpot(96, 50), edgeSpot(50, 96), edgeSpot(4, 4), edgeSpot(96, 96)],
  } } } as StorefrontSection];
  for (const locale of [null, "ar"] as const) {
    entries.push({ id: locale ? "noor-look-edges-rtl" : "noor-look-edges", family: "integration:noor", title: `Noor lookbook points at the photo's edges, ${locale ? "RTL" : "LTR"}`, page: "home", theme: edges, focus: { include: [".noor-look-media"] }, scenario: { noor: "active", menu: "compact", ...(locale ? { locale } : {}) } });
  }
  const slideshow = { ...homeEntry, id: "noor-home-slideshow", title: "Noor transparent header over the hero's slides", theme: clone(home) };
  slideshow.theme.pages.home[0] = { id: "noor-slideshow", type: "hero", version: 1, skin: { app: `${NOOR_ID}/noor_hero`, values: { autoplay: false, layout: "overlay" } }, settings: {
    layout: "full-bleed",
    slides: [
      { image: "banner-eid", focalPoint: { x: 50, y: 50 }, alt: "The Eid edit", heading: "The Eid edit", text: "Handwoven colour for the celebrations ahead.", buttonLabel: "Shop the collection", link: "/collections/col-eid" },
      { image: "banner-boishakh", focalPoint: { x: 50, y: 50 }, alt: "Handwoven sarees", heading: "Made by hand", text: "Meet the weavers behind every piece.", buttonLabel: "Explore sarees", link: "/categories/women" },
    ],
  } };
  entries.push(slideshow);
  entries.push({ id: "noor-listing", family: "integration:noor", title: "Noor product cards + core listing filters", page: "category", theme: clone(base), focus: WHOLE_PAGE, scenario: { noor: "active", menu: "compact" } });
  entries.push({ id: "noor-cart", family: "integration:noor", title: "Noor chrome + populated core cart and checkout", page: "cart", theme: clone(base), focus: WHOLE_PAGE, scenario: { noor: "active", menu: "compact", cart: "three" } });
  const landing = clone(base);
  landing.pages.landing = { "eid-sale": { title: "Noor product campaign", description: "A packed app campaign with the store's actual checkout form.", sections: noorLandingSections() } };
  entries.push({ id: "noor-landing", family: "integration:noor", title: "Noor campaign + actual core order form", page: "landing", theme: landing, focus: WHOLE_PAGE, scenario: { noor: "active", menu: "compact", product: "fashion" }, widths: [320] });
  // The campaign chrome with the store's light or dark switch and its country
  // and language forms: below 380 px the switch once wrapped onto a row of its
  // own under the bar, and the forms rendered unstyled below the footer.
  const campaignChrome = clone(landing);
  campaignChrome.tokens = { ...campaignChrome.tokens, colorSchemeToggle: true, darkColors: storefrontDarkPalette(campaignChrome.tokens.colors) };
  entries.push({
    id: "noor-landing-chrome",
    family: "integration:noor",
    title: "Noor campaign header and footer with the colour switch and the country and language forms",
    page: "landing",
    theme: campaignChrome,
    focus: { include: ["body"], exclude: ["#main-content"] },
    scenario: { noor: "active", menu: "compact", product: "fashion", localization: true },
    widths: [320, 360],
    interact: [
      { expectInside: ".noor-header-shell.is-campaign [data-color-scheme-toggle]", container: ".noor-header-shell.is-campaign .noor-header-bar" },
      { expectSameRow: [".noor-header-shell.is-campaign [data-noor-order-link]", ".noor-header-shell.is-campaign [data-color-scheme-toggle]"] },
      { expectInside: "[data-footer-localization]", container: ".noor-footer.is-campaign" },
    ],
  });
  const unavailableOrder = clone(landing);
  unavailableOrder.pages.landing!["eid-sale"]!.sections = noorLandingSections().filter((section) => section.type === "app" && section.settings.app === `${NOOR_ID}/landing_order`).map((section) => section.type === "app" ? { ...section, settings: { ...section.settings, values: { ...section.settings.values, assurances: [] } } } : section);
  entries.push({ id: "noor-landing-no-cod", family: "integration:noor", title: "Noor order section when inline checkout is unavailable", page: "landing", theme: unavailableOrder, focus: { include: [".scalius-order-form-unavailable"] }, scenario: { noor: "active", menu: "compact", product: "fashion", checkout: "no-cod" } });
  return entries;
}

let cached: GalleryEntry[] | null = null;

/** Every entry, in family order; ids are unique and stable. */
export function galleryEntries(): GalleryEntry[] {
  if (cached) return cached;
  const entries = [
    ...templateEntries(),
    ...shopEntries(),
    ...youngShopEntries(),
    ...sectionEntries(),
    ...blockEntries(),
    ...cardEntries(),
    ...navigationEntries(),
    ...listingEntries(),
    ...catalogEntries(),
    ...productEntries(),
    ...tokenEntries(),
    ...appEntries(),
    ...noorEntries(),
    ...noorSectionEntries(),
    ...pageEntries(),
    ...privatePageEntries(),
    ...payingEntries(),
    ...localeEntries(),
  ];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new Error(`Duplicate gallery entry id: ${entry.id}`);
    seen.add(entry.id);
    // The storefront renders the default theme for an invalid document: an entry must be saveable.
    const parsed = storefrontThemeDocumentSchema.safeParse(entry.theme);
    if (!parsed.success) {
      throw new Error(`Gallery entry ${entry.id} has an invalid theme: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
    }
  }
  cached = entries;
  return entries;
}

/** Entries a test registers while the gallery runs (the private pages' rendered property tests), by id. */
const registered = new Map<string, GalleryEntry>();

export function galleryEntry(id: string): GalleryEntry | null {
  return registered.get(id) ?? combinationEntry(id) ?? galleryEntries().find((entry) => entry.id === id) ?? null;
}

/** The states the private pages' rendered tests draw a theme in (each a cart the buyer can hold). */
export const PRIVATE_PAGES_STATES = ["base", "lines", "decide", "empty", "bn", "ar", "many", "five", "one", "max", "customer", "customer-protected", "customer-five", "long-words"] as const;
export type PrivatePagesState = (typeof PRIVATE_PAGES_STATES)[number];

/** Long Bangla titles: a line's words at their longest in the store's second language. */
const BANGLA_LONG_CART = JSON.stringify({
  items: {
    "line:v3:prod_0:variant:var_0:p:none": { id: "prod_0", slug: "jamdani", name: "হাতে বোনা ঢাকাই জামদানি শাড়ি, বোতল সবুজ জমিনে সোনালি পাড় ও আনস্টিচড ব্লাউজ পিস", price: 6500, quantity: 1, variantId: "var_0", propertiesHash: "none", options: [{ name: "রং", label: "বোতল সবুজ" }] },
    "line:v3:prod_1:variant:var_1:p:none": { id: "prod_1", slug: "panjabi", name: "সুতির পাঞ্জাবি, হাতের কাজ করা কলার ও বোতাম, ঈদের বিশেষ সংগ্রহ", price: 1490, quantity: 2, variantId: "var_1", propertiesHash: "none" },
  },
});

/** A cart with a line that asks for a decision, a store kit with an add-on and an app's offer row, and a sold-out line. */
function linesCart(): string {
  const soldOut = galleryCartSeed("sold-out").items;
  const extra = Object.values(soldOut).find((item) => fixtureProductSoldOut((item as { id: string }).id)) as { id: string; slug: string; name: string; price: number } | undefined;
  const cart = JSON.parse(GALLERY_CART) as { items: Record<string, unknown> };
  cart.items[GALLERY_KIT.key] = GALLERY_KIT.line;
  if (extra) cart.items[`line:v3:${extra.id}:variant:var_${extra.id}:p:none`] = { id: extra.id, slug: extra.slug, name: extra.name, price: extra.price, quantity: 1, variantId: `var_${extra.id}`, propertiesHash: "none" };
  return JSON.stringify(cart);
}

/** Twenty lines the store sells (a theme's blocks under every line repeat twenty times). */
/** The base cart's first line alone (`one`), or as `count` lines of their own (`max`: the most a buyer is likely to hold). */
function repeatedCart(count: number): string {
  const [line] = Object.values(JSON.parse(GALLERY_CART).items as Record<string, Record<string, unknown>>);
  return JSON.stringify({ items: Object.fromEntries(Array.from({ length: count }, (_, index) => [
    `line:v3:prod_${index}:variant:var_prod_${index}:p:none`,
    { ...line, id: `prod_${index}`, slug: undefined, variantId: `var_prod_${index}` },
  ])) });
}

function manyCart(count = 20): string {
  const products = Array.from({ length: 60 }, (_, index) => cardProduct(index)).filter((product) => product.availableForSale).slice(0, count);
  return JSON.stringify({ items: Object.fromEntries(products.map((product) => [
    `line:v3:${product.id}:variant:var_${product.id}:p:none`,
    { id: product.id, slug: product.slug, name: product.name, price: product.discountedPrice, quantity: 1, variantId: `var_${product.id}`, propertiesHash: "none" },
  ])) });
}

/**
 * Registers a cart page drawn with a theme's private pages (a test's
 * generated document, compiled by the caller with the store's compiler) in
 * one state: the buyer UI cart entry of a store that delivers, its lines and
 * every kind of app block (`base`); a line asking for a decision, a store kit
 * with an add-on once per kit and an app's offer row, and a sold-out line (`lines`); the base cart with a
 * line asking for a decision and nothing sold out (`decide`); no cart (`empty`); long Bangla
 * titles (`bn`); an Arabic, right-to-left presence (`ar`); twenty lines (`many`); one line (`one`) and
 * 99 (`max`); the customer's game cart with its protection offered (`customer`) or taken on two
 * accounts (`customer-protected`), and protected with four more of its games, five lines (`customer-five`). `page: "home"` draws the homepage instead, where the cart drawer opens. With `noor`, the
 * store has Noor installed, so a theme from it draws its header and footer;
 * with `localization`, the store sells in two markets; with `abroad`, it delivers to the United Kingdom too.
 */
export function registerPrivatePagesEntry(id: string, theme: StorefrontThemeDocument, state: PrivatePagesState = "base", options: { noor?: boolean; localization?: boolean; abroad?: boolean; terms?: boolean; slowCheckMs?: number; page?: "home" | "sample-checkout" | "sample-receipt" | "sample-account" | GalleryAccountPage } = {}): GalleryEntry {
  const base = galleryEntry(entryId("app", "buyer-ui"))!;
  // `decide`: the base cart, whose first line asks for a decision and every line sells, so Place order reaches the question.
  const customer = state === "customer" ? "offer" as const : state === "customer-protected" || state === "customer-five" ? "protected" as const : undefined;
  const cart: Record<string, string> = state === "empty" ? {} : { "cart:v3": customer ? galleryCustomerCart(customer === "protected", state === "customer-five" ? 4 : 0) : state === "bn" ? BANGLA_LONG_CART : state === "lines" ? linesCart() : state === "many" ? manyCart() : state === "five" ? manyCart(5) : state === "one" ? repeatedCart(1) : state === "max" ? repeatedCart(99) : GALLERY_CART };
  const scenario: GalleryScenario = {
    ...base.scenario, delivering: true, buyerUiKinds: true, storage: cart,
    // Noor installed and active: its header and footer skins draw the theme's chrome.
    ...(options.noor ? { noor: "active" as const, menu: "compact" as const } : {}),
    // Two markets, the first in two languages: a public footer offers a country and a language.
    ...(options.localization ? { localization: true } : {}),
    ...(options.abroad ? { addressApp: true } : {}),
    ...(options.terms ? { requireTerms: true } : {}),
    ...(options.slowCheckMs ? { slowCheckMs: Math.min(options.slowCheckMs, 5000) } : {}),
    ...(state === "lines" || state === "decide" ? { lineStates: true } : {}),
    ...(state === "five" ? { drawerFooterKinds: true } : {}),
    ...(state === "long-words" ? { longWords: true } : {}),
    // The customer's cart: its protection app's blocks alone.
    ...(customer ? { customer, buyerUiKinds: false } : {}),
    ...(state === "bn" ? { locale: "bn" as const, product: "bangla" as const } : state === "ar" ? { locale: "ar" as const } : {}),
  };
  const entry: GalleryEntry = { ...base, id, family: "private-pages:property", title: `Private pages property ${id} (${state})`, theme, scenario, ...(options.page ? { page: options.page } : {}) };
  registered.set(id, entry);
  return entry;
}

/**
 * Registers the account page drawn under a theme whose header and footer are
 * the gallery's theme app for buyer pages (chrome-app.ts: `chrome` names its
 * stylesheet, a theme's or a hostile one), or the store's own chrome
 * (`none`), with the light or dark switch offered and the device's scheme.
 */
export function registerBuyerChromeEntry(id: string, chrome: "theme" | "forged" | "none", probeApp: string | null = null, page: "account" | "account-order" | "account-order-paid" = "account"): GalleryEntry {
  const base = galleryEntry(entryId("app", "buyer-ui"))!;
  const theme = clone(base.theme);
  const colors = theme.tokens.colors;
  theme.tokens = { ...theme.tokens, colorScheme: "system", colorSchemeToggle: true, darkColors: storefrontDarkPalette(colors) };
  const app = probeApp ?? (chrome === "forged" ? "forged.chrome" : "gallery.chrome");
  if (chrome !== "none") theme.apps = { ...theme.apps, skins: { ...theme.apps?.skins, header: { app: `${app}/gallery_header`, values: {} }, footer: { app: `${app}/gallery_footer`, values: {} } } };
  const scenario: GalleryScenario = { menu: "compact", ...(chrome !== "none" ? { buyerChrome: chrome } : {}), ...(probeApp ? { buyerChromeApp: probeApp } : {}) };
  const entry: GalleryEntry = { id, family: "buyer-chrome", title: `A theme's chrome on the account (${chrome})`, page, theme, focus: WHOLE_PAGE, scenario };
  registered.set(id, entry);
  return entry;
}
