// Tests for storefront modules: render a section, component or skin through the
// same batch protocol the storefront uses, with realistic fixture data. A
// skin's markup is held to its target's embed rule (a product_main skin must
// place exactly one buy form), as the storefront holds it.
//
//   import storefront from "./storefront";
//   import { renderSection, fixtureProductCard } from "@scalius/plugin-sdk/storefront/testing";
//
//   const html = renderSection(storefront, "hero", { heading: "Hello" });

import {
  STOREFRONT_COMPONENT_ABI,
  STOREFRONT_COMPONENT_LIMITS,
  STOREFRONT_SECTION_SKIN_PROJECTIONS,
  storefrontEmbedRule,
  type StorefrontComponentJob,
  type StorefrontComponentTarget,
  type StorefrontFloatSlot,
  type StorefrontFooterData,
  type StorefrontHeaderData,
  type StorefrontImage,
  type StorefrontIslandContext,
  type StorefrontIslandModule,
  type StorefrontListingPage,
  type StorefrontModule,
  type StorefrontPlacedOffer,
  type StorefrontProductCard,
  type StorefrontProductCardData,
  type StorefrontProductPage,
  type StorefrontProductState,
  type StorefrontSearchSuggestion,
  STOREFRONT_SEARCH_SUGGESTIONS_MAX,
  type StorefrontWarranty,
  type StorefrontRenderContext,
  type StorefrontRenderJob,
  type StorefrontResolvedSettings,
  type StorefrontSectionSkinData,
  type StorefrontSectionSkinSettings,
  type StorefrontSkinJob,
  type StorefrontSkinnableSection,
  type StorefrontSkinTarget,
  type StorefrontSkinUnit,
  type StorefrontSpecification,
  type StorefrontTile,
} from "@scalius/shared/plugins/storefront-protocol";
import type { PluginManifestInput } from "@scalius/shared/plugins";
import { splitStorefrontEmbeds } from "@scalius/shared/plugins/storefront-embeds";
import type { ProductSlotComponentProps } from "./define";
import { formatMoney } from "./locale";
import { isSearchableQuery } from "@scalius/shared/search-query";
import { storefrontThemeRoutes } from "@scalius/shared/storefront-routes";
import { storefrontSectionDefault, storefrontVisibleSection, type StorefrontSectionOf } from "@scalius/shared/storefront-theme/sections";
import { coreSectionSkinSettings, type CoreSectionResolver } from "@scalius/shared/storefront-theme/skins";
import { checkStorefrontHeaderHtml, type StorefrontHeaderCheckOptions } from "@scalius/shared/plugins/storefront-html-check";
import { sanitizePluginHtml } from "@scalius/shared/plugins/html";
import { CARD_KEY_SPECS_MAX } from "@scalius/shared/card-facts";
import { pluginPublicSettingValues, PLUGIN_SETTING_TRANSLATIONS_KEY, type PluginSettingField, type PluginSettingTranslations } from "@scalius/shared/plugins/settings-schema";

export { checkStorefrontHeaderHtml } from "@scalius/shared/plugins/storefront-html-check";

/**
 * What the storefront shows of a component's markup (the host's sanitizer),
 * and how many elements and attributes it left out: assert `dropped` is 0.
 * `oversizedProps`, present only when there are some, names the islands
 * whose props it left out for being over
 * `STOREFRONT_COMPONENT_LIMITS.islandPropsBytes` (they mount with none).
 */
export function storefrontShown(html: string, pluginId: string): { html: string; dropped: number; oversizedProps?: string[] } {
  const result = sanitizePluginHtml(html, { pluginId });
  if (!result.ok) throw new Error(`The storefront would show nothing: ${result.reason}.`);
  return { html: result.html, dropped: result.dropped, ...(result.oversizedProps.length > 0 ? { oversizedProps: result.oversizedProps } : {}) };
}

/** The problem an island's oversized props make, in words an author can act on; none when every island's props fit. */
function islandPropsIssues(html: string): string[] {
  const result = sanitizePluginHtml(html, { pluginId: "app.check" });
  if (!result.ok) return [];
  return result.oversizedProps.map((island) => `The island ${island} gets no props: its data-props is over ${STOREFRONT_COMPONENT_LIMITS.islandPropsBytes} bytes (islandPropsBytes). Pass less, or load the rest from the app's routes with context.fetchApp.`);
}

/** Assert declared header capabilities without requiring search, nav or account. */
export function assertHeaderContract(html: string, options: StorefrontHeaderCheckOptions = {}): void {
  const issues = checkStorefrontHeaderHtml(html, options);
  if (issues.length) throw new Error(`Invalid header markup: ${issues.join(" ")}`);
}

export function fixtureContext(overrides: Partial<StorefrontRenderContext> = {}): StorefrontRenderContext {
  return {
    store: { name: "Acme Store", currency: "BDT", storeCurrency: "BDT", locale: "en-BD", language: "en", timeZone: "Asia/Dhaka", logo: null, darkLogo: null },
    page: { kind: "home", path: "/" },
    assets: "/_x/acme.theme/0123456789abcdef/",
    preview: false,
    app: { settings: {} },
    ...overrides,
  };
}

/**
 * An app's render context `app` as the storefront builds it: its settings it
 * declares `public`, defaults filled, the merchant's `values` over them,
 * translatable text in `language` (through `translations`, then the
 * setting's own value). Pass it as `context.app`.
 */
export function fixtureAppContext(
  manifest: { settings?: readonly unknown[] },
  values: Record<string, unknown> = {},
  options: { language?: string; defaultLanguage?: string; translations?: PluginSettingTranslations } = {},
): NonNullable<StorefrontRenderContext["app"]> {
  const language = options.language ?? "en";
  const stored = { ...values, [PLUGIN_SETTING_TRANSLATIONS_KEY]: options.translations ?? {} };
  return { settings: pluginPublicSettingValues((manifest.settings ?? []) as PluginSettingField[], stored, { locale: language, defaultLocale: options.defaultLanguage ?? "en" }) };
}

/** The sample product's specifications, as the store's table lists them (a number's value carries its unit). */
const SAMPLE_SPECIFICATIONS: StorefrontSpecification[] = [
  { key: "material", group: "Fabric", label: "Material", value: "Linen", unit: null, keySpec: true },
  { key: "weight", group: "Fabric", label: "Weight", value: "180 gsm", unit: "gsm", keySpec: true },
  { key: "sleeve", group: "Fit", label: "Sleeve", value: "Long", unit: null, keySpec: false },
];

/** A card's key specs, from the same rows as the product page's table. */
function cardKeySpecs(specifications: readonly StorefrontSpecification[]): Pick<StorefrontProductCard, "keySpecs"> {
  return { keySpecs: specifications.filter((row) => row.keySpec).slice(0, CARD_KEY_SPECS_MAX).map(({ key, label, value, unit }) => ({ key, label, value, unit })) };
}

export function fixtureProductCard(overrides: Partial<StorefrontProductCard> = {}): StorefrontProductCard {
  return {
    id: "prod_1",
    title: "Linen shirt",
    url: "/products/linen-shirt",
    price: { amountMinor: 120000, currency: "BDT", formatted: "৳1,200" },
    compareAt: { amountMinor: 150000, currency: "BDT", formatted: "৳1,500" },
    priceVaries: false,
    percentOff: 20,
    image: { url: "https://media.example.com/shirt-480.webp", srcset: "https://media.example.com/shirt-480.webp 480w, https://media.example.com/shirt-960.webp 960w", width: 960, height: 1200, alt: "Linen shirt" },
    hoverImage: null,
    soldOut: false,
    rating: { average: 4.6, count: 12 },
    quickAdd: true,
    needsOptions: false,
    cardFacts: [],
    fields: {},
    ...overrides,
  };
}

export function fixtureHeaderData(overrides: Partial<StorefrontHeaderData> = {}): StorefrontHeaderData {
  return {
    store: { name: "Acme Store", url: "/", logo: null, darkLogo: null, logoWidth: 140 },
    menu: [
      { title: "New in", url: "/collections/new", children: [] },
      { title: "Women", url: "/categories/women", children: [{ title: "Dresses", url: "/categories/dresses", children: [] }] },
    ],
    categories: [{ title: "Women", url: "/categories/women", children: [] }],
    announcement: { text: "Free delivery over ৳2,000", url: null },
    routes: storefrontThemeRoutes(),
    searchParam: "q",
    ...overrides,
  };
}

export function fixtureFooterData(overrides: Partial<StorefrontFooterData> = {}): StorefrontFooterData {
  return {
    store: {
      name: "Acme Store", url: "/", logo: null, darkLogo: null, logoWidth: 140, footerLogo: null,
      phone: "+8801700000000", email: "hello@acme.example", address: "Dhaka",
      tagline: "Clothes that last", about: "A family shop.\n\nWe sew what we sell.", copyright: "Acme Ltd",
      // As Store details saves them, in order: a merchant label, and an icon from Files or none.
      social: [
        { id: "social_facebook", network: "facebook", label: "Facebook", url: "https://facebook.com/acme", icon: null },
        {
          id: "social_video", network: "youtube", label: "Our video channel", url: "https://youtube.com/@acme",
          icon: { url: "https://media.example.com/acme/video-icon-160.webp", srcset: null, width: null, height: null, alt: "Our video channel" },
        },
      ],
    },
    menus: [{ title: "Help", items: [{ title: "Shipping", url: "/pages/shipping", children: [] }] }],
    policies: [{ title: "Privacy", url: "/policies/privacy" }],
    newsletter: true,
    routes: { ...storefrontThemeRoutes(), newsletter: "/newsletter" },
    year: 2026,
    ...overrides,
  };
}

export function fixtureProductPage(overrides: Partial<StorefrontProductPage["product"]> = {}): StorefrontProductPage {
  const card = fixtureProductCard();
  return {
    product: {
      id: card.id,
      title: card.title,
      url: card.url,
      brand: { title: "Acme", url: "/brands/acme" },
      descriptionHtml: "<p>Breathable linen, cut for the heat.</p>",
      tabs: [{ title: "Care", html: "<p>Wash cold, dry flat.</p>" }],
      media: card.image ? [{ ...card.image, kind: "image", video: null }] : [],
      price: card.price,
      compareAt: card.compareAt,
      priceVaries: false,
      availability: "in_stock",
      rating: card.rating,
      options: [{ name: "Size", values: [{ label: "M", swatch: null, swatchImage: null }, { label: "L", swatch: null, swatchImage: null }] }],
      variants: [
        { id: "sku_m", title: "M", options: ["M"], price: card.price, compareAt: card.compareAt, available: true, image: null, warrantyId: null },
        { id: "sku_l", title: "L", options: ["L"], price: card.price, compareAt: card.compareAt, available: false, image: null, warrantyId: null },
      ],
      fields: {},
      warranties: [],
      placedOffers: [],
      breadcrumbs: [{ title: "Home", url: "/" }, { title: "Shirts", url: "/categories/shirts" }, { title: card.title, url: card.url }],
      ...overrides,
    },
  };
}

export function fixtureListingPage(overrides: Partial<StorefrontListingPage> = {}): StorefrontListingPage {
  return {
    kind: "category",
    title: "Shirts",
    descriptionHtml: "<p>Shirts for every day.</p>",
    image: null,
    cards: [fixtureProductCard(), fixtureProductCard({ id: "prod_2", title: "Oxford shirt", quickAdd: false, compareAt: null, percentOff: null })],
    total: 2,
    totalIsCapped: false,
    page: 1,
    pageCount: 1,
    breadcrumbs: [{ title: "Home", url: "/" }],
    fields: {},
    filters: { placement: "sidebar" },
    ...overrides,
  };
}

/** What the fixture store resolves a section's references to: the fixture card, photo and facts. */
const fixtureSectionResolver: CoreSectionResolver = {
  image: (mediaId) => ({ ...fixtureProductCard().image!, alt: `Photo ${mediaId}` }),
  products: () => ({
    title: "New arrivals",
    url: "/collections/new",
    cards: [fixtureProductCard(), fixtureProductCard({ id: "prod_2", title: "Oxford shirt", quickAdd: false, compareAt: null, percentOff: null })],
  }),
  tiles: (kind, ids) => ids.map((id, index) => ({
    id,
    title: `${kind === "category" ? "Category" : "Collection"} ${index + 1}`,
    url: `/${kind === "category" ? "categories" : "collections"}/${id}`,
    image: fixtureProductCard().image,
    cards: kind === "collection" ? [fixtureProductCard()] : [],
  })),
  promotion: () => ({ endsAt: "2026-12-31T18:00:00.000Z" }),
  product: () => fixtureProductCard(),
  deliveryFacts: () => [
    { title: "Delivery in Dhaka", detail: "1-2 days" },
    { title: "Cash on delivery", detail: "Pay when it arrives" },
  ],
  objectField: () => [],
};

/** The settings a section skin of `type` gets: the projection of a new section of that type. */
type SectionSkinSettingsOf<Type extends StorefrontSkinnableSection> = StorefrontSectionSkinSettings[Type];

/**
 * What a merchant filled into each core section a skin can draw, in core's
 * own stored shape: slides, tiles, categories, collections, cards, questions,
 * rows and words, each naming fixture media, products and categories by id.
 * The sample and other stores project these (the empty store keeps a new
 * section's defaults), so every `section:<type>` skin has something to draw.
 */
const SAMPLE_SECTION_SETTINGS: { [Type in StorefrontSkinnableSection]: StorefrontSectionOf<Type>["settings"] } = {
  hero: {
    layout: "cover", tall: false, words: "start", ground: "soft",
    slides: [
      { image: "media_hero_1", focalPoint: { x: 50, y: 40 }, alt: "Linen shirts on a rail", heading: "Summer linen", text: "Light shirts for hot days.", buttonLabel: "Shop now", link: "/collections/new", product: "prod_1" },
      { image: "media_hero_2", focalPoint: { x: 50, y: 50 }, alt: "A folded cotton scarf", heading: "Scarves in season", text: "Hand-dyed cotton.", buttonLabel: "See scarves", link: "/categories/scarves" },
    ],
  },
  "usp_strip": { style: "icons", source: { kind: "delivery-facts" } },
  "category_tiles": { style: "round", title: "Shop by category", categoryIds: ["cat_shirts", "cat_trousers", "cat_scarves", "cat_shoes"] },
  collections: { carousel: "large", collectionIds: ["col_new", "col_sale", "col_linen"], title: "Collections" },
  "product_rail": { title: "New arrivals", source: { kind: "newest" }, limit: 12 },
  "product_grid": { title: "Best sellers", source: { kind: "popular" }, columns: 4, rows: 2 },
  "deal_block": { title: "Weekend deal", source: { kind: "on-sale" }, promotionId: "promo_weekend" },
  "product_tabs": {
    title: "Shop the season",
    tabs: [{ label: "New", source: { kind: "newest" } }, { label: "On sale", source: { kind: "on-sale" } }, { label: "Popular", source: { kind: "popular" } }],
    limit: 8,
  },
  lookbook: { title: "The linen edit", mediaId: "media_lookbook", source: { kind: "newest" }, photo: "tall" },
  banner: { layout: "full", heading: "Free delivery over ৳2,000", text: "In Dhaka, within two days.", mediaId: "media_banner", cta: { label: "Shop now", href: "/collections/new" } },
  "shop_by": {
    title: "Shop by occasion",
    cards: [
      { mediaId: "media_office", title: "Office", subtitle: "Shirts and trousers", href: "/collections/office" },
      { mediaId: "media_wedding", title: "Weddings", href: "/collections/weddings" },
      { mediaId: "media_travel", title: "Travel", subtitle: "Light and packable", href: "/collections/travel" },
    ],
  },
  "banner_mosaic": {
    tiles: [
      { mediaId: "media_mosaic_1", alt: "The summer sale", href: "/collections/sale" },
      { mediaId: "media_mosaic_2", alt: "New linen", href: "/collections/new" },
      { mediaId: "media_mosaic_3", alt: "Scarves", href: "/categories/scarves" },
    ],
  },
  "brand_wall": { title: "Our brands", style: "rail" },
  editorial: { layout: "rich-text", heading: "About Acme", body: "Clothes made to last, cut and sewn in Dhaka." },
  faq: {
    heading: "Questions",
    items: [
      { question: "How long does delivery take?", answer: "One to two days in Dhaka, three to five elsewhere." },
      { question: "Can I return an item?", answer: "Yes, within seven days with the receipt." },
    ],
  },
  specifications: { heading: "Specifications", rows: [{ label: "Fabric", value: "Linen" }, { label: "Fit", value: "Regular" }, { label: "Care", value: "Machine wash cold" }] },
  "utility_cards": {
    cards: [
      { title: "Track an order", text: "See where your parcel is.", href: "/account/orders" },
      { title: "Size guide", text: "Find your fit.", href: "/pages/size-guide" },
      { title: "Contact us", text: "We answer within a day.", href: "/pages/contact" },
    ],
  },
  "seo_text": { heading: "Linen shirts in Bangladesh", body: "Acme cuts its linen shirts in Dhaka from European flax: breathable, durable and soft after every wash." },
  newsletter: { heading: "Join our list", text: "New arrivals and sales, once a week.", email: "optional", whatsapp: false },
};

/**
 * A core section's projection as the store hands it to a `section:<type>`
 * skin, at the projection's version: a section filled in as a merchant
 * fills it (slides, tiles, categories, cards, questions and words) mapped by
 * the host's own mapper (`coreSectionSkinSettings`), so every field the
 * sealed type `StorefrontSectionSkinSettings[type]` declares is present and
 * the skin has content to draw. References resolve to fixture data (a
 * product source to two cards, a media id to the fixture photo, category
 * and collection ids to tiles, a delivery-facts source to two facts).
 * `settings` replaces top-level fields of the projection; pass the values
 * your test is about (an empty list, to test a skin with nothing to show).
 */
export function fixtureSectionSkinData<Type extends StorefrontSkinnableSection>(
  type: Type,
  settings: Partial<SectionSkinSettingsOf<Type>> = {},
): StorefrontSectionSkinData<SectionSkinSettingsOf<Type>> {
  return sectionSkinData(type, settings, fixtureSectionResolver, [{ id: "brand_1", title: "Acme", url: "/brands/acme", image: fixtureProductCard().image, cards: [] }]);
}

/** `content`: the merchant's filled-in section (`SAMPLE_SECTION_SETTINGS`); without it, a new section's defaults (the empty store). */
function sectionSkinData<Type extends StorefrontSkinnableSection>(
  type: Type,
  settings: Partial<SectionSkinSettingsOf<Type>>,
  resolver: CoreSectionResolver,
  brands: StorefrontTile[],
  content = true,
): StorefrontSectionSkinData<SectionSkinSettingsOf<Type>> {
  if (!Object.hasOwn(STOREFRONT_SECTION_SKIN_PROJECTIONS, type)) throw new Error(`${type} is not a core section a skin can draw.`);
  const created = storefrontSectionDefault(type, type);
  const section = storefrontVisibleSection(content ? { ...created, settings: structuredClone(SAMPLE_SECTION_SETTINGS[type]) } as typeof created : created);
  const projection = coreSectionSkinSettings(section, resolver);
  return {
    type,
    version: STOREFRONT_SECTION_SKIN_PROJECTIONS[type],
    settings: { ...projection, ...settings } as SectionSkinSettingsOf<Type>,
    // A brand wall's brands, and a collections section's fallback products.
    tiles: type === "brand_wall" ? brands : [],
    cards: type === "collections" ? resolver.products({} as never).cards : [],
  };
}

/** The projection a skin target gets (a `section:<type>` target: the section's). */
export type SkinData<Target extends StorefrontSkinTarget> = Target extends StorefrontSkinUnit
  ? Extract<StorefrontSkinJob, { target: Target }>["data"]
  : Target extends `section:${infer Type extends StorefrontSkinnableSection}`
    ? StorefrontSectionSkinData<SectionSkinSettingsOf<Type>>
    : StorefrontSectionSkinData;

/** The fixture projection a skin target gets. */
export function fixtureSkinData(target: StorefrontSkinTarget): StorefrontSkinJob["data"] {
  switch (target) {
    case "header": return fixtureHeaderData();
    case "footer": return fixtureFooterData();
    case "product_card": return { product: fixtureProductCard(), position: 0, aboveFold: true };
    case "product_main": return fixtureProductPage();
    case "listing_main": return fixtureListingPage();
    default: return fixtureSectionSkinData(target.slice("section:".length) as StorefrontSkinnableSection) as StorefrontSectionSkinData;
  }
}

// ── Fixture stores ──────────────────────────────────────────────────────

/**
 * The stores `pnpm plugin preview` renders an app on, so a theme that works
 * only on its developer's store shows its breakage on the developer's
 * machine: `sample` (the fixtures above), `empty` (a new store: no products,
 * categories, menus, logo, policies or contact details, and a bare product
 * where one must exist) and `other` (another shop with its own name, logo,
 * catalogue, brand and currency).
 */
export const FIXTURE_STORES = ["sample", "empty", "other"] as const;
export type FixtureStoreName = (typeof FIXTURE_STORES)[number];

export interface FixtureStore {
  name: FixtureStoreName;
  /** One line for a preview heading. */
  description: string;
  context(overrides?: Partial<StorefrontRenderContext>): StorefrontRenderContext;
  /** What a `products` setting resolves to in this store. */
  productCards(): StorefrontProductCard[];
  /** What an `image` setting resolves to in this store. */
  image(): StorefrontImage | null;
  productPage(overrides?: Partial<StorefrontProductPage["product"]>): StorefrontProductPage;
  /** The projection a skin target gets in this store. */
  skinData(target: StorefrontSkinTarget): StorefrontSkinJob["data"];
}

/**
 * What `context.searchSuggestions(query, options)` answers in a fixture
 * store: its product cards whose title holds the query, typed as
 * `StorefrontSearchSuggestion`, at most `limit` (1 to
 * STOREFRONT_SEARCH_SUGGESTIONS_MAX, default 5); `[]` for a query too short
 * to search. Use it as the stub an island test gives its context.
 */
export function fixtureSearchSuggestions(store: FixtureStoreName, query: string, options: { limit?: number } = {}): StorefrontSearchSuggestion[] {
  const cards = fixtureStore(store).productCards();
  const typed = query.trim().toLocaleLowerCase();
  if (!isSearchableQuery(typed)) return [];
  const asked = Number.isFinite(options.limit) ? Math.trunc(options.limit!) : 5;
  const limit = Math.min(STOREFRONT_SEARCH_SUGGESTIONS_MAX, Math.max(1, asked));
  return cards
    .filter((card) => card.title.toLocaleLowerCase().includes(typed))
    .slice(0, limit)
    .map((card) => ({
      productId: card.id,
      title: card.title,
      url: card.url,
      image: card.image,
      price: card.price,
      compareAt: card.compareAt,
      priceVaries: card.priceVaries,
      available: !card.soldOut,
    }));
}

/** The sample shop's linen shirt as a card: the bare fixture card with the key specs the store sends. */
function sampleCard(overrides: Partial<StorefrontProductCard> = {}): StorefrontProductCard {
  return fixtureProductCard({ ...cardKeySpecs(SAMPLE_SPECIFICATIONS), cardFacts: SAMPLE_CARD_FACTS, swatches: SAMPLE_SWATCHES, ...overrides });
}

/** The sample shop's facts beside a card's key specs. */
const SAMPLE_CARD_FACTS: NonNullable<StorefrontProductCard["cardFacts"]> = [{ kind: "delivery", text: "Free delivery" }];

/** The colours the sample shop's cards come in, and one more. */
const SAMPLE_SWATCHES: NonNullable<StorefrontProductCard["swatches"]> = { values: [{ label: "White", swatch: "#f4f1ea" }, { label: "Indigo", swatch: "#2f3f6b" }], more: 1 };

/** The sample shop's store warranty on its shirt's in-stock size; the sold-out size has none. */
const SAMPLE_WARRANTY: StorefrontWarranty = {
  id: "wty_acme_care", name: "Acme care", provider: "store", duration: { value: 6, unit: "months" }, replacementDays: 7, terms: "Bring it back with the receipt.",
  summary: "6 months store warranty · 7-day replacement",
};

const bdt = (amountMinor: number, formatted: string) => ({ amountMinor, currency: "BDT", formatted });

/** The sample shop's summer set placed under its shirt: a kit of the shirt and a scarf. */
const SAMPLE_PLACED_KIT: StorefrontPlacedOffer = {
  productId: "prod_set", variantId: "sku_set", title: "Summer set", url: "/products/summer-set", sku: "SET-1", options: [],
  image: { url: "https://media.example.com/set-480.webp", srcset: null, width: 960, height: 960, alt: "Summer set" },
  price: bdt(160000, "৳1,600"), compareAt: bdt(200000, "৳2,000"), available: true, needsChoices: false, availability: "in_stock",
  kit: {
    components: [
      { productId: "prod_1", variantId: "sku_m", title: "Linen shirt", url: "/products/linen-shirt", image: null, options: [{ name: "Size", value: "M" }], quantity: 1, delivery: "physical", price: bdt(120000, "৳1,200") },
      { productId: "prod_scarf", variantId: "sku_scarf", title: "Cotton scarf", url: null, image: null, options: [], quantity: 1, delivery: "physical", price: bdt(80000, "৳800") },
    ],
    componentCount: 2, unavailableItems: 0,
    price: bdt(160000, "৳1,600"), compareAt: bdt(200000, "৳2,000"), saving: bdt(40000, "৳400"), savingPercent: 20, availability: "in_stock",
  },
};

const SAMPLE_STORE: FixtureStore = {
  name: "sample",
  description: "A sample shop: Acme Store, clothing, prices in BDT; its shirt has specifications and key specs.",
  context: (overrides) => fixtureContext(overrides),
  productCards: () => fixtureSectionResolver.products({} as never).cards.map((card) => ({ ...card, ...cardKeySpecs(SAMPLE_SPECIFICATIONS), cardFacts: SAMPLE_CARD_FACTS, swatches: SAMPLE_SWATCHES })),
  image: () => fixtureProductCard().image,
  productPage: (overrides) => {
    const page = fixtureProductPage({ specifications: SAMPLE_SPECIFICATIONS });
    const variants = page.product.variants.map((variant) => ({ ...variant, warrantyId: variant.available ? SAMPLE_WARRANTY.id : null }));
    return { product: { ...page.product, variants, warranties: [SAMPLE_WARRANTY], placedOffers: [SAMPLE_PLACED_KIT], ...overrides } };
  },
  skinData: (target) => {
    switch (target) {
      case "product_card": return { product: sampleCard(), position: 0, aboveFold: true };
      case "product_main": return SAMPLE_STORE.productPage();
      default: return fixtureSkinData(target);
    }
  },
};

/** A product with nothing optional: no photo, price cut, rating, brand, description or options. */
function bareCard(overrides: Partial<StorefrontProductCard> = {}): StorefrontProductCard {
  return fixtureProductCard({
    id: "prod_bare", title: "Untitled product", url: "/products/untitled-product",
    compareAt: null, percentOff: null, image: null, hoverImage: null, rating: null, quickAdd: true, keySpecs: [], ...overrides,
  });
}

const emptySectionResolver: CoreSectionResolver = {
  image: () => null,
  products: () => ({ title: "", url: null, cards: [] }),
  tiles: () => [],
  promotion: () => null,
  deliveryFacts: () => [],
  objectField: () => [],
};

const EMPTY_STORE: FixtureStore = {
  name: "empty",
  description: "A new store: no products, categories, menus, logo, policies or contact details.",
  context: (overrides) => fixtureContext({ store: { name: "New Store", currency: "BDT", locale: "en-BD", language: "en", timeZone: "Asia/Dhaka", logo: null, darkLogo: null }, ...overrides }),
  productCards: () => [],
  image: () => null,
  productPage: (overrides) => {
    const card = bareCard();
    return {
      product: {
        id: card.id, title: card.title, url: card.url, brand: null, descriptionHtml: "", media: [],
        price: card.price, compareAt: null, priceVaries: false, availability: "in_stock", rating: null,
        options: [], variants: [{ id: "sku_bare", title: card.title, options: [], price: card.price, compareAt: null, available: true, image: null, warrantyId: null }], warranties: [], placedOffers: [],
        fields: {}, breadcrumbs: [{ title: "Home", url: "/" }, { title: card.title, url: card.url }], specifications: [],
        ...overrides,
      },
    };
  },
  skinData: (target) => {
    switch (target) {
      case "header": return fixtureHeaderData({ store: { name: "New Store", url: "/", logo: null, darkLogo: null, logoWidth: 140 }, menu: [], categories: [], announcement: null, searchScopes: [] });
      case "footer": return fixtureFooterData({
        store: { name: "New Store", url: "/", logo: null, darkLogo: null, logoWidth: 140, footerLogo: null, phone: null, email: null, address: null, tagline: null, about: null, copyright: null, social: [] },
        menus: [], policies: [], newsletter: false,
      });
      case "product_card": return { product: bareCard(), position: 0, aboveFold: true };
      case "product_main": return EMPTY_STORE.productPage();
      // A new store's listing shows no filters (nothing to narrow): no placement.
      case "listing_main": return (({ filters: _none, ...page }) => page)(fixtureListingPage({ title: "All products", descriptionHtml: null, cards: [], total: 0, children: [] }));
      // A new store's sections are as a merchant adds them: nothing filled in yet.
      default: return sectionSkinData(target.slice("section:".length) as StorefrontSkinnableSection, {}, emptySectionResolver, [], false) as StorefrontSectionSkinData;
    }
  },
};

const usd = (amountMinor: number) => ({ amountMinor, currency: "USD", formatted: `$${(amountMinor / 100).toFixed(2)}` });
const otherImage = (name: string, alt: string): StorefrontImage => ({
  url: `https://media.example.com/harbor/${name}-640.webp`,
  srcset: `https://media.example.com/harbor/${name}-640.webp 640w, https://media.example.com/harbor/${name}-1280.webp 1280w`,
  width: 1280, height: 1280, alt,
});
const OTHER_LOGO: StorefrontImage = { url: "https://media.example.com/harbor/logo.png", srcset: "https://media.example.com/harbor/logo.png 320w", width: 320, height: 96, alt: "Harbor & Pine" };
/** Its light version, for dark pages. */
const OTHER_DARK_LOGO: StorefrontImage = { url: "https://media.example.com/harbor/logo-light.png", srcset: "https://media.example.com/harbor/logo-light.png 320w", width: 320, height: 96, alt: "Harbor & Pine" };

const OTHER_SPECIFICATIONS: StorefrontSpecification[] = [
  { key: "diameter", group: "Size", label: "Diameter", value: "10 in", unit: "in", keySpec: true },
  { key: "weight", group: "Size", label: "Weight", value: "5.1 lb", unit: "lb", keySpec: false },
  { key: "material", group: "Care", label: "Material", value: "Cast iron", unit: null, keySpec: true },
  { key: "oven-safe-to", group: "Care", label: "Oven safe to", value: "500 °F", unit: "°F", keySpec: true },
];

function otherCard(overrides: Partial<StorefrontProductCard> = {}): StorefrontProductCard {
  return fixtureProductCard({
    id: "prod_skillet", title: "Cast-iron skillet", url: "/products/cast-iron-skillet",
    price: usd(4800), compareAt: null, percentOff: null, priceVaries: true,
    image: otherImage("skillet", "Cast-iron skillet"), rating: { average: 4.9, count: 312 }, quickAdd: false, needsOptions: true,
    ...cardKeySpecs(OTHER_SPECIFICATIONS),
    ...overrides,
  });
}

/** Harbor & Pine's maker's warranty on every skillet size. */
const OTHER_WARRANTY: StorefrontWarranty = {
  id: "wty_harbor_goods", name: "Harbor Goods lifetime", provider: "brand", duration: { value: 10, unit: "years" }, replacementDays: null, terms: null,
  summary: "10 years brand warranty",
};

function otherCards(): StorefrontProductCard[] {
  return [
    otherCard(),
    otherCard({ id: "prod_board", title: "End-grain cutting board, walnut", url: "/products/walnut-board", price: usd(7200), compareAt: usd(9000), percentOff: 20, priceVaries: false, image: otherImage("board", "Walnut cutting board"), quickAdd: true, needsOptions: false, keySpecs: [] }),
    otherCard({ id: "prod_kettle", title: "Enamel kettle", url: "/products/enamel-kettle", price: usd(3900), priceVaries: false, image: otherImage("kettle", "Enamel kettle"), rating: null, soldOut: true, quickAdd: false, needsOptions: false, keySpecs: [] }),
  ];
}

const otherSectionResolver: CoreSectionResolver = {
  image: (mediaId) => otherImage(`media-${mediaId}`, "Kitchen shelf"),
  products: () => ({ title: "Kitchen", url: "/categories/kitchen", cards: otherCards() }),
  tiles: (kind, ids) => ids.map((id, index) => ({
    id, title: kind === "category" ? ["Kitchen", "Garden", "Outdoor"][index % 3]! : `Season ${index + 1}`,
    url: `/${kind === "category" ? "categories" : "collections"}/${id}`, image: otherImage(`tile-${index}`, "Tile"),
    cards: kind === "collection" ? [otherCard()] : [],
  })),
  promotion: () => ({ endsAt: "2026-11-30T05:00:00.000Z" }),
  deliveryFacts: () => [{ title: "Ships in 2 days", detail: "Free over $75" }],
  objectField: () => [],
};

const OTHER_STORE: FixtureStore = {
  name: "other",
  description: "Another shop: Harbor & Pine, kitchenware, a logo, prices in USD.",
  context: (overrides) => fixtureContext({ store: { name: "Harbor & Pine", currency: "USD", locale: "en-US", language: "en", timeZone: "America/New_York", logo: OTHER_LOGO, darkLogo: OTHER_DARK_LOGO }, ...overrides }),
  productCards: otherCards,
  image: () => otherImage("hero", "Kitchen shelf"),
  productPage: (overrides) => {
    const card = otherCard();
    return {
      product: {
        id: card.id, title: card.title, url: card.url, brand: { title: "Harbor Goods", url: "/brands/harbor-goods" },
        descriptionHtml: "<p>Pre-seasoned and oven-safe to 500°F.</p>",
        // A photo, then the maker's video by its poster.
        media: [{ ...card.image!, kind: "image", video: null }, { ...otherImage("skillet-side", "Skillet from the side"), kind: "video", video: { url: "https://media.example.com/harbor/skillet.mp4", durationMs: 41_000 } }],
        price: card.price, compareAt: null, priceVaries: true, availability: "in_stock", rating: card.rating,
        options: [{ name: "Diameter", values: [{ label: "10 in", swatch: null, swatchImage: null }, { label: "12 in", swatch: null, swatchImage: null }] }],
        variants: [
          { id: "sku_10", title: "10 in", options: ["10 in"], price: usd(4800), compareAt: null, available: true, image: null, warrantyId: OTHER_WARRANTY.id },
          { id: "sku_12", title: "12 in", options: ["12 in"], price: usd(5800), compareAt: null, available: true, image: null, warrantyId: OTHER_WARRANTY.id },
        ],
        fields: {}, warranties: [OTHER_WARRANTY], placedOffers: [], breadcrumbs: [{ title: "Home", url: "/" }, { title: "Kitchen", url: "/categories/kitchen" }, { title: card.title, url: card.url }], specifications: OTHER_SPECIFICATIONS,
        ...overrides,
      },
    };
  },
  skinData: (target) => {
    switch (target) {
      case "header": return fixtureHeaderData({
        store: { name: "Harbor & Pine", url: "/", logo: OTHER_LOGO, darkLogo: OTHER_DARK_LOGO, logoWidth: 180 },
        menu: [{ title: "Kitchen", url: "/categories/kitchen", children: [] }, { title: "Garden", url: "/categories/garden", children: [] }, { title: "Journal", url: "/blog", children: [] }],
        categories: [{ title: "Kitchen", url: "/categories/kitchen", children: [] }, { title: "Garden", url: "/categories/garden", children: [] }],
        announcement: { text: "Free shipping over $75", url: "/categories/kitchen" },
      });
      case "footer": return fixtureFooterData({
        store: { name: "Harbor & Pine", url: "/", logo: OTHER_LOGO, darkLogo: OTHER_DARK_LOGO, logoWidth: 180, footerLogo: null, phone: "+1 207 555 0142", email: "hello@harborpine.example", address: "Portland, Maine", tagline: "Kitchenware since 1962", about: null, copyright: null, social: [{ id: "harbor_instagram", network: "instagram", label: "Instagram", url: "https://instagram.com/harborpine", icon: null }] },
        menus: [{ title: "Shop", items: [{ title: "Kitchen", url: "/categories/kitchen", children: [] }] }],
        policies: [{ title: "Returns", url: "/policies/returns" }],
      });
      case "product_card": return { product: otherCard(), position: 0, aboveFold: true };
      case "product_main": return OTHER_STORE.productPage();
      case "listing_main": return fixtureListingPage({ title: "Kitchen", descriptionHtml: "<p>Tools that last.</p>", cards: otherCards(), total: 3, children: [], filters: { placement: "bar" } });
      default: return sectionSkinData(target.slice("section:".length) as StorefrontSkinnableSection, {}, otherSectionResolver, [{ id: "brand_h", title: "Harbor Goods", url: "/brands/harbor-goods", image: OTHER_LOGO, cards: [] }]) as StorefrontSectionSkinData;
    }
  },
};

/** One of the preview's fixture stores. Render your skins and sections over all three in your own tests too. */
export function fixtureStore(name: FixtureStoreName): FixtureStore {
  switch (name) {
    case "sample": return SAMPLE_STORE;
    case "empty": return EMPTY_STORE;
    case "other": return OTHER_STORE;
    default: throw new Error(`${String(name)} is not a fixture store (${FIXTURE_STORES.join(", ")}).`);
  }
}

/**
 * The problems the storefront would find in a skin's markup: a missing
 * required embed (it then draws the core unit instead), embeds the target
 * does not allow (they render nothing) and islands whose props are over
 * their bound (they mount with none).
 */
export function checkSkinHtml(target: StorefrontSkinTarget, html: string): string[] {
  const split = splitStorefrontEmbeds(html, storefrontEmbedRule(target));
  const issues = split.missing.map((kind) => `A ${target} skin must place <scalius-embed kind="${kind}"> (the SDK's ${kind === "buy_form" ? "<BuyForm />" : kind}); without it the store draws its own.`);
  const wrapped = split.wrapped ?? 0;
  if (wrapped > 0) {
    issues.push(`${wrapped} embed(s) sit inside a <form>, <a> or <button> and render nothing: the store's forms and controls cannot nest in yours. Place them outside.`);
  }
  if (split.dropped > wrapped) {
    const rule = storefrontEmbedRule(target);
    const named = [
      ...(rule.slots ? [`slot names ${rule.slots.join(", ")}`] : []),
      ...(rule.productModules ? [`product_module names ${rule.productModules.join(", ")}`] : []),
      ...(rule.buyFormParts ? [`buy_form_part names ${rule.buyFormParts.join(", ")}`] : []),
    ];
    issues.push(`${split.dropped - wrapped} embed(s) render nothing here: ${target} allows ${Object.keys(rule.allowed).join(", ") || "none"}${named.length ? ` (${named.join("; ")}, each once)` : ""}.`);
  }
  issues.push(...islandPropsIssues(html));
  return issues;
}

export interface RenderOptions extends StorefrontHeaderCheckOptions {
  context?: Partial<StorefrontRenderContext>;
  /** The records a section or component `reads` (`fixtureObjects`). */
  objects?: FixtureObjects;
}

/** The records a part's declared `reads` give it (its `objects` prop). */
export type FixtureObjects = NonNullable<ProductSlotComponentProps["objects"]>;

/**
 * The records of your own types as the store hands them to a section or a
 * component that `reads` them: each type under its full name
 * (`<app id>.<type>`) with its declared fields. A type that is not declared
 * or not public and an undeclared field throw, as the store would show
 * nothing.
 *
 *   const objects = fixtureObjects(manifest, { questions: [{ product: "p1", question: "Is it cotton?" }] });
 *   renderComponent(storefront, "questions", "product.below", {}, { objects });
 */
export function fixtureObjects(
  manifest: Pick<PluginManifestInput, "id" | "objects">,
  records: Record<string, readonly Record<string, unknown>[]>,
): FixtureObjects {
  const declared = manifest.objects ?? {};
  return Object.fromEntries(Object.entries(records).map(([type, list]) => {
    const object = declared[type];
    if (!object) throw new Error(`${manifest.id} declares no object type ${JSON.stringify(type)} (it has: ${Object.keys(declared).join(", ") || "none"}).`);
    if (!object.storefront) throw new Error(`The object type ${type} is not public: a storefront part reads it once the manifest says storefront: true.`);
    if (!Array.isArray(list)) throw new Error(`The records of ${type} are a list of their fields: [{ ${object.fields[0]?.key ?? "field"}: … }].`);
    const fields = Object.fromEntries(object.fields.map((field) => [field.key, field.type]));
    return [`${manifest.id}.${type}`, {
      fields,
      records: list.map((data, index) => {
        const unknown = Object.keys(data).find((key) => !Object.hasOwn(fields, key));
        if (unknown) throw new Error(`${type} has no field ${JSON.stringify(unknown)} (its fields: ${Object.keys(fields).join(", ")}).`);
        const reckoned = Object.keys(data).find((key) => fields[key] === "decimal" && typeof data[key] === "number");
        if (reckoned) throw new Error(`${type}.${reckoned} is a decimal: the store gives it as text, "${String(data[reckoned])}", not as a number.`);
        return { id: `${type}_${index + 1}`, handle: null, data };
      }),
    }];
  }));
}

function renderOne(module: StorefrontModule, job: StorefrontRenderJob, options: RenderOptions): string {
  const reply = module.render({ abi: STOREFRONT_COMPONENT_ABI, context: fixtureContext(options.context), jobs: [job] });
  const result = reply.results[0];
  if (!result) throw new Error("The module answered no result.");
  if ("error" in result) throw new Error(result.error);
  return result.html;
}

/** A component section's HTML, with the records it reads as `objects` (throws what the component threw). */
export function renderSection(module: StorefrontModule, type: string, settings: StorefrontResolvedSettings = {}, options: RenderOptions = {}): string {
  return renderOne(module, { id: "job_1", kind: "section", type, instanceId: `app-${type}`, settings, ...(options.objects ? { objects: options.objects } : {}) }, options);
}

/**
 * A component's HTML at one of its targets: in a product slot over the
 * fixture product page (or `data`) with the records it reads as `objects`
 * (`fixtureObjects`), in a card slot over the fixture card (or `data`), in a
 * header, footer or floating slot with its settings alone, on `page` with `props` (what the proxy route answers). Throws
 * when the storefront would drop it: a component places no embed (not even
 * a slot).
 */
export function renderComponent(
  module: StorefrontModule,
  type: string,
  target: StorefrontComponentTarget,
  settings: StorefrontResolvedSettings = {},
  options: RenderOptions & { data?: StorefrontProductPage | StorefrontProductCardData; props?: Record<string, unknown> } = {},
): string {
  const job = (target === "page"
    ? { target, props: options.props ?? {} }
    : target.startsWith("product.")
      ? { target, instanceId: `app-${type}`, data: options.data ?? fixtureProductPage(), objects: options.objects ?? {} }
      : target.startsWith("product_card.")
        ? { target, data: options.data ?? fixtureSkinData("product_card") }
        : { target }) as Omit<StorefrontComponentJob, "id" | "kind" | "type" | "settings">;
  const html = renderOne(module, { id: "job_1", kind: "component", type, settings, ...job } as StorefrontComponentJob, options);
  const split = splitStorefrontEmbeds(html, storefrontEmbedRule("component"));
  if (split.dropped > 0) throw new Error(`Component ${JSON.stringify(type)} (${target}): ${split.dropped} embed(s) render nothing in a component.`);
  return html;
}

/**
 * A skin's HTML over its target's fixture projection (or yours). Throws on
 * each problem `checkSkinHtml` names (a missing required embed makes the
 * storefront draw the core unit instead; an embed the target does not allow,
 * or an island whose props are over their bound, renders without that part)
 * and, for headers, on invalid markup.
 */
export function renderSkin<Target extends StorefrontSkinTarget>(
  module: StorefrontModule,
  component: string,
  target: Target,
  settings: StorefrontResolvedSettings = {},
  data?: SkinData<Target>,
  options: RenderOptions = {},
): string {
  const job = {
    id: "job_1", kind: "skin", target, component, settings,
    data: data ?? fixtureSkinData(target),
    ...(target.startsWith("section:") ? { instanceId: target.slice("section:".length) } : {}),
  } as StorefrontSkinJob;
  const html = renderOne(module, job, options);
  const issues = checkSkinHtml(target, html);
  if (target === "header") {
    try {
      assertHeaderContract(html, options);
    } catch (error) {
      issues.push((error as Error).message);
    }
  }
  if (issues.length > 0) throw new Error(`Skin ${JSON.stringify(component)} (${target}): ${issues.join(" ")}`);
  return html;
}

export function renderHeader(module: StorefrontModule, component: string, settings: StorefrontResolvedSettings = {}, data: Partial<StorefrontHeaderData> = {}, options: RenderOptions = {}): string {
  return renderSkin(module, component, "header", settings, fixtureHeaderData(data), options);
}

export function renderFooter(module: StorefrontModule, component: string, settings: StorefrontResolvedSettings = {}, data: Partial<StorefrontFooterData> = {}, options: RenderOptions = {}): string {
  return renderSkin(module, component, "footer", settings, fixtureFooterData(data), options);
}

export function renderProductCard(module: StorefrontModule, component: string, settings: StorefrontResolvedSettings = {}, product: Partial<StorefrontProductCard> = {}, options: RenderOptions = {}): string {
  return renderSkin(module, component, "product_card", settings, { product: fixtureProductCard(product), position: 0, aboveFold: false }, options);
}

export interface MountIslandOptions {
  /** On a product page, the buy form as the page opens; leave it out for a page without one. */
  product?: Partial<StorefrontProductState>;
  /** What your public routes answer (`context.fetchApp`); without it a call fails the test. */
  fetchApp?: (path: string, init?: RequestInit) => Response | Promise<Response>;
  /**
   * The floating slot the component is in: `context.float` is then its box, as the store opens and closes it.
   * `busy`: something else is open (or this visit had its dialog), so `open()` answers false.
   */
  float?: { slot: StorefrontFloatSlot; busy?: boolean };
  /** Anything else of the context your island uses. */
  context?: Partial<StorefrontIslandContext>;
}

/**
 * Mounts an island on markup your section or component rendered, as the store
 * does in the browser: the first `<Island>` in it, with the props the server
 * wrote. Needs a document: start the test file with
 * `// @vitest-environment happy-dom`.
 *
 *   const page = mountIsland(finder, renderComponent(storefront, "size_guide", "product.below", {}, { objects }), { product: { variantId: null } });
 *   page.element.querySelector("button")!.click();
 *   page.choose({ variantId: "v_m" });   // the buyer picks another SKU
 *   page.unmount();
 *
 *   const chat = mountIsland(contact, renderComponent(storefront, "contact", "float.button"), { float: { slot: "float.button" } });
 *   chat.element.querySelector("a")!.click();   // chat.float.isOpen(), then chat.float.close() as the buyer does
 */
export function mountIsland<Props>(island: StorefrontIslandModule<Props>, html: string, options: MountIslandOptions = {}): {
  element: HTMLElement;
  /** The buyer changes the buy form: `context.product.onChange` listeners hear the new state. */
  choose(change: Partial<StorefrontProductState>): void;
  /** The floating box around it (`options.float`), as the buyer has it. */
  float: {
    isOpen(): boolean;
    /** The buyer closes it, with the store's button or Escape: `context.float.onChange` listeners hear it, and `open()` is refused until his next press in the box. */
    close(): void;
  };
  /** The store removes the island: its cleanup runs, its listeners stop. */
  unmount(): void;
} {
  if (typeof document === "undefined") throw new Error("mountIsland needs a document: install happy-dom and start the test file with // @vitest-environment happy-dom");
  const page = document.createElement("div");
  page.innerHTML = html;
  const element = page.querySelector<HTMLElement>("scalius-island");
  if (!element) throw new Error("The markup holds no <Island>.");
  document.body.appendChild(page);
  let state: StorefrontProductState = { variantId: null, quantity: 1, inputs: {}, purchaseOptions: [], available: false, busy: false, error: null, ...options.product };
  const listeners = new Set<(next: StorefrontProductState) => void>();
  let open = options.float?.slot === "float.bar";
  const floatListeners = new Set<(open: boolean) => void>();
  const setOpen = (next: boolean) => {
    if (open === next) return;
    open = next;
    for (const listener of floatListeners) listener(open);
  };
  const { float } = options;
  // As the store has it: a panel opens by a press in its own box, and nothing opens again by itself once the buyer closed it.
  let mayOpen = float?.slot !== "float.button";
  if (float?.slot === "float.button") element.addEventListener("click", () => { mayOpen = true; }, { capture: true });
  const render = fixtureContext();
  const cleanup = island.mount(element, (element.dataset.props ? JSON.parse(element.dataset.props) : undefined) as Props, {
    pluginId: "acme.app",
    assets: render.assets,
    language: render.store.language,
    currency: render.store.currency,
    formatMoney: (money) => formatMoney(render, money),
    openCart: () => {},
    quickAdd: async () => false,
    onCart: (listener) => {
      listener({ count: 0, subtotal: { amountMinor: 0, currency: render.store.currency, formatted: formatMoney(render, { amountMinor: 0, currency: render.store.currency }) } });
      return () => {};
    },
    signedIn: () => false,
    fetchApp: async (path, init) => {
      if (!options.fetchApp) throw new Error(`The island called fetchApp(${JSON.stringify(path)}): give mountIsland a fetchApp that answers it.`);
      return options.fetchApp(path, init);
    },
    ...(options.product ? { product: {
      state: () => structuredClone(state),
      onChange: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    } } : {}),
    ...(float ? { float: {
      open: () => { if (!open && (float.busy || !mayOpen)) return false; setOpen(true); return true; },
      close: () => setOpen(false),
      onChange: (listener) => { floatListeners.add(listener); listener(open); return () => { floatListeners.delete(listener); }; },
    } } : {}),
    ...options.context,
  });
  return {
    element,
    float: {
      isOpen: () => open,
      close: () => { mayOpen = false; setOpen(false); },
    },
    choose(change) {
      state = { ...state, ...change };
      for (const listener of listeners) listener(structuredClone(state));
    },
    unmount() {
      cleanup?.();
      listeners.clear();
      floatListeners.clear();
      page.remove();
    },
  };
}
