/**
 * The fixture API: answers every read a storefront page makes (the batch
 * and its parts, single reads) for one gallery entry, in the API's public
 * envelope. An unknown read answers 404 and is recorded, so the gallery
 * index can show what a page asked for and did not get.
 */
import { BANGLA_CHECKOUT_LANGUAGE_DATA } from "@scalius/shared/checkout-language";
import {
  HOME_PRODUCT_LIST_LIMIT,
  homeSectionRequests,
  storeShapeFromFacts,
  type StorefrontSection,
  compileStorefrontPrivatePages,
  privatePagesContextOf,
  withPrivatePagesDigest,
  type StorefrontThemeDocument,
  storefrontBlockIconMedia,
} from "@scalius/shared/storefront-theme";
import { GALLERY_ACCOUNT_PAGES, type GalleryEntry } from "./entries";
import { galleryAccountAnswer } from "./account";
import { fixtureProductSoldOut, GALLERY_CUSTOMER, GALLERY_KIT } from "./cart-seed";
import { payingAnswer, payingCheckoutConfig, payingQuoteFacts } from "./paying";
import {
  BANGLA_STORE_NAME,
  FIXTURE_POLICIES,
  STORE_NAME,
  cardProducts,
  cardProduct,
  fixtureProductIndexOf,
  categoryDetail,
  fixtureBrands,
  fixtureBusiness,
  fixtureCategoryTree,
  fixtureCollection,
  fixtureFacets,
  fixtureFooterMenus,
  fixtureMenu,
  fixtureOrigin,
  fixturePage,
  fixtureShippingMethods,
  homeCategory,
  mediaAsset,
  productDetail,
  EXTREME_PRODUCT_INDEXES,
  FIXTURE_CATEGORY_IDS,
} from "./fixtures";
import { goodApps, goodOf, goodsShelf } from "./goods";
import { fixtureObject, objectMediaIds } from "./objects";
import { galleryArticle, galleryArticles, galleryComparison, galleryGiftCardBalance, GALLERY_ONLINE_GATEWAYS, galleryPaymentView, withGalleryOffers } from "./pages";
import { NOOR_EXTENSION, noorSectionSurfaces } from "./noor";
import { GALLERY_LISTING_EXTENSION } from "./listing-app-extension";
import { galleryFloatExtensions } from "./float-app-extension";
import { shopCategories, shopCategory, shopFacets, shopMedia, shopMenu, shopName, shopProductPage, shopProducts, shopRow, shopTotal } from "./shops";
import { GALLERY_CHROME_EXTENSION, GALLERY_FORGED_CHROME_EXTENSION, galleryProbeChromeApp } from "./chrome-app-extension";

/**
 * The fixture API lives on the gallery server under the entry's id, so the
 * page's server reads and its browser reads (the cart, recommendations) both
 * reach the entry's fixtures: `<origin>/__gallery/api/<entry id>/api/v1/...`.
 */
export const GALLERY_API_PREFIX = "/__gallery/api/";

export function galleryApiBase(origin: string, entryId: string): string {
  return `${origin}${GALLERY_API_PREFIX}${entryId}`;
}

/** The API path of a fixture API URL path (`/__gallery/api/<id>/api/v1/x` is `/api/v1/x`). */
function apiPath(path: string): string {
  return path.startsWith(GALLERY_API_PREFIX) ? path.slice(GALLERY_API_PREFIX.length).replace(/^[^/]*/, "") : path;
}
const GALLERY_LOGO_ID = "logo-nakshi-bazar";

/** The places of a real shop: every district, and a city with more thanas than a screen holds, one with a long name. A list of three shows none of what a buyer meets. */
const DISTRICTS = ("Dhaka,Chattogram,Sylhet,Bagerhat,Bandarban,Barguna,Barishal,Bhola,Bogura,Brahmanbaria,Chandpur,Chapainawabganj,Chuadanga,Cox's Bazar,Cumilla,Dinajpur,Faridpur,Feni,Gaibandha,Gazipur,"
  + "Gopalganj,Habiganj,Jamalpur,Jashore,Jhalokathi,Jhenaidah,Joypurhat,Khagrachhari,Khulna,Kishoreganj,Kurigram,Kushtia,Lakshmipur,Lalmonirhat,Madaripur,Magura,Manikganj,Meherpur,Moulvibazar,Munshiganj,"
  + "Mymensingh,Naogaon,Narail,Narayanganj,Narsingdi,Natore,Netrokona,Nilphamari,Noakhali,Pabna,Panchagarh,Patuakhali,Pirojpur,Rajbari,Rajshahi,Rangamati,Rangpur,Satkhira,Shariatpur,Sherpur,Sirajganj,Sunamganj,Tangail,Thakurgaon").split(",");
const DHAKA_THANAS = ("Dhanmondi,Gulshan,Adabor,Badda,Banani,Bangshal,Cantonment,Chawkbazar,Dakshinkhan,Darus Salam,Demra,Dhamrai,Dohar,Gendaria,Hazaribagh,Jatrabari,Kadamtali,Kafrul,Kalabagan,Kamrangirchar,Keraniganj,Khilgaon,"
  + "Khilkhet,Kotwali,Lalbagh,Mirpur,Mirpur-10 Benarashi Palli and Pallabi Extension,Mohakhali,Mohammadpur,Motijheel,Nawabganj,New Market,Paltan,Ramna,Rampura,Sabujbagh,Savar,Shah Ali,Shahbagh,Sher-e-Bangla Nagar,Shyampur,Sutrapur,Tejgaon,Turag,Uttara,Uttarkhan,Vatara,Wari").split(",");
const place = (name: string) => ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name });

const envelope = (data: unknown) => JSON.stringify({ success: true, data });

const compiled = new WeakMap<StorefrontThemeDocument, StorefrontThemeDocument["privatePages"]>();
/**
 * The buyer's own pages as a save leaves them: compiled. Without it a theme's
 * colours for its cart, checkout, receipt and account are not on the page,
 * and what is judged there is a shop nobody has.
 */
function savedPrivatePages(theme: StorefrontThemeDocument) {
  if (Object.keys(theme.privatePages.compiled.css).length > 0) return theme.privatePages;
  if (!compiled.has(theme)) compiled.set(theme, withPrivatePagesDigest({ ...theme, privatePages: compileStorefrontPrivatePages(theme.privatePages, privatePagesContextOf(theme)).value }).privatePages);
  return compiled.get(theme)!;
}

/** The document the entry's pages read (with its logo when the scenario has one). */
export function entryTheme(entry: GalleryEntry): StorefrontThemeDocument {
  const theme = { ...entry.theme, privatePages: savedPrivatePages(entry.theme) };
  return entry.scenario.logo ? { ...theme, brand: { ...theme.brand, logo: GALLERY_LOGO_ID } } : theme;
}

const inBangla = (entry: GalleryEntry) => entry.scenario.locale === "bn";
/** The store's categories: a whole shop's own, else the 1,000+ link tree. */
const categoryTree = (entry: GalleryEntry) => entry.scenario.young ? { nodes: [], truncated: false } : entry.scenario.shop ? { nodes: shopCategories(entry.scenario.shop, inBangla(entry)), truncated: false } : fixtureCategoryTree();

export function galleryNavigation(entry: GalleryEntry) {
  if (entry.scenario.shop) return shopMenu(entry.scenario.shop, inBangla(entry));
  if (entry.scenario.young) return [];
  const menu = fixtureMenu();
  return entry.scenario.menu === "compact"
    ? menu.slice(0, 5).map((item) => ({ ...item, subMenu: item.subMenu?.slice(0, 3).map((group) => ({ ...group, subMenu: group.subMenu?.slice(0, 3) })) }))
    : menu;
}

export function galleryStoreShape(entry: GalleryEntry) {
  if (entry.scenario.shop) {
    const categories = shopCategories(entry.scenario.shop, false);
    const roots = categories.filter((node) => !node.parentId).length;
    const total = shopTotal(entry.scenario.shop);
    return storeShapeFromFacts({
      productCount: total, skuCount: total * 3, topCategoryCount: roots, categoryDepth: categories.length > roots ? 2 : roots ? 1 : 0, categoryGroups: categories.length - roots,
      menu: galleryNavigation(entry), brandCount: 0, hasCollections: false, hasDeliveryMethods: true, hasKeySpecs: total > 20, hasEmiPlans: false, hasDigitalLines: false,
      hasReviews: entry.scenario.shop !== "new", hasContentBlocks: false,
    });
  }
  const young = entry.scenario.young === true;
  return storeShapeFromFacts({
    productCount: entry.scenario.catalogSize ?? 1240,
    skuCount: entry.scenario.catalogSize ?? 4800,
    topCategoryCount: young ? 0 : 18,
    categoryDepth: young ? 0 : 3,
    categoryGroups: young ? 0 : 7,
    menu: galleryNavigation(entry),
    brandCount: young ? 0 : 24,
    hasCollections: !young,
    hasDeliveryMethods: true,
    hasKeySpecs: !young,
    hasEmiPlans: !young,
    hasDigitalLines: !young,
    hasReviews: !young,
    hasContentBlocks: !young,
  });
}

function markets(entry: GalleryEntry) {
  // Two markets, the first in two languages: the footer offers a country and a language.
  if (entry.scenario.localization) {
    return {
      markets: [
        { id: "mkt_backup", handle: "bangladesh", name: "Bangladesh", isBackup: true, countries: ["BD"], presences: [{ value: "", locale: "en" }, { value: "bn", locale: "bn" }] },
        { id: "mkt_gb", handle: "united-kingdom", name: "United Kingdom", isBackup: false, countries: ["GB"], presences: [{ value: "en-gb", locale: "en" }] },
      ],
    };
  }
  // A store that also delivers to the United Kingdom: the checkout offers the country and its free-text fields.
  if (entry.scenario.addressApp) {
    return { markets: [{ id: "mkt_backup", handle: "bangladesh", name: "Bangladesh and United Kingdom", isBackup: true, countries: ["BD", "GB"], presences: [{ value: "", locale: "en" }] }] };
  }
  if (entry.scenario.locale === "bn") {
    return { markets: [{ id: "mkt_backup", handle: "bangladesh", name: "Bangladesh", isBackup: true, countries: ["BD"], presences: [{ value: "", locale: "bn" }, { value: "en", locale: "en" }] }] };
  }
  if (entry.scenario.locale === "ar") {
    return {
      markets: [
        { id: "mkt_backup", handle: "bangladesh", name: "Bangladesh", isBackup: true, countries: ["BD"], presences: [{ value: "", locale: "en" }] },
        { id: "mkt_ae", handle: "uae", name: "United Arab Emirates", isBackup: false, countries: ["AE"], presences: [{ value: "ar-ae", locale: "ar" }] },
      ],
    };
  }
  return undefined;
}

function layout(entry: GalleryEntry) {
  const theme = entryTheme(entry);
  const business = fixtureBusiness();
  return {
    analytics: [],
    navigation: galleryNavigation(entry),
    categoryTree: categoryTree(entry),
    footerMenus: entry.scenario.young || entry.scenario.shop === "new" || entry.scenario.shop === "honey" ? [] : fixtureFooterMenus(),
    currency: { code: "BDT", symbol: "৳", decimalPlaces: 2, priceIncrementMinor: 100 },
    ...(markets(entry) ? { markets: markets(entry) } : {}),
    theme,
    // The store's cookie question is part of what floats: the store sends events from its server, so it asks.
    ...(entry.scenario.floats ? { tracking: { serverEvents: true, consentOtherRegions: "opt_in" } } : {}),
    ...(entry.scenario.noor || entry.scenario.listingApp || entry.scenario.buyerChrome || entry.scenario.floats
      ? { appExtensions: [
        ...(entry.scenario.noor === "active" ? [NOOR_EXTENSION] : []),
        ...(entry.scenario.listingApp ? [GALLERY_LISTING_EXTENSION] : []),
        ...(entry.scenario.floats ? galleryFloatExtensions(entry.scenario.floats) : []),
        ...(entry.scenario.buyerChromeApp ? [galleryProbeChromeApp(entry.scenario.buyerChromeApp)].filter((app) => app !== null)
          : entry.scenario.buyerChrome ? [entry.scenario.buyerChrome === "forged" ? GALLERY_FORGED_CHROME_EXTENSION : GALLERY_CHROME_EXTENSION] : []),
      ] }
      : {}),
    brand: { logo: theme.brand.logo ? mediaAsset(GALLERY_LOGO_ID, `${STORE_NAME} logo`) : null, darkLogo: null, footerLogo: null, favicon: null },
    skinMedia: storefrontBlockIconMedia(theme.blocks).map(({ mediaId }) => mediaAsset(mediaId)),
    storeShape: galleryStoreShape(entry),
    // The slots the entry's apps draw blocks at, as the API names an active app's approved extensions.
    buyerUiSlots: [...new Set(checkoutApps(entry).map((block) => block.target))],
    business: entry.scenario.shop ? { ...business, companyName: shopName(entry.scenario.shop, inBangla(entry)) } : entry.scenario.locale === "bn" ? { ...business, companyName: BANGLA_STORE_NAME } : business,
    seo: { socialImage: "", returnPolicy: { enabled: true, category: "finite", returnWindowDays: 7, returnFees: "free" } },
    // The API serves the store language; a Bangla store speaks Bangla in its chrome too.
    ...(entry.scenario.locale === "bn" ? { storefrontCopy: { languageCode: "bn" } } : {}),
    timeZone: "Asia/Dhaka",
    // The Platform settings take origins: the gallery server answers `/api/v1`
    // on its own origin (by the page's Referer in the browser), so the page's
    // browser reads (the cart's delivery rates) have an API to call.
    platform: { apiUrl: fixtureOrigin(), storefrontUrl: fixtureOrigin() },
    policies: FIXTURE_POLICIES,
    ...(entry.scenario.good === undefined ? {} : goodApps(entry.scenario.good, entry.scenario.locale === "bn")),
    ...(entry.scenario.addressApp ? { appServices: { address: { id: ADDRESS_APP_ID, countries: ["GB"] }, signIn: [] } } : {}),
  };
}

/** The address app the gallery store has installed (the layout names it; the checkout suggests through it). */
const ADDRESS_APP_ID = "acme.addresses/lookup";
const ADDRESS_SUGGESTIONS = [
  { id: "addr_1", text: "10 Downing Street", secondaryText: "Westminster, London SW1A 2AA" },
  { id: "addr_2", text: "10 Downing Place", secondaryText: "Cambridge CB2 3NY" },
  { id: "addr_3", text: "10 Downing Road", secondaryText: "Manchester M11 4JT" },
];
const RESOLVED_ADDRESSES: Record<string, Record<string, string>> = {
  addr_1: { countryCode: "GB", line1: "10 Downing Street", dependentLocality: "Westminster", locality: "London", adminArea: "England", postalCode: "SW1A 2AA" },
  addr_2: { countryCode: "GB", line1: "10 Downing Place", locality: "Cambridge", adminArea: "England", postalCode: "CB2 3NY" },
  addr_3: { countryCode: "GB", line1: "10 Downing Road", locality: "Manchester", adminArea: "England", postalCode: "M11 4JT" },
};

/**
 * The POSTs the checkout page makes from the browser: abandoned-checkout
 * capture (nothing to save in the gallery), and the
 * address app's suggest and resolve. null for any other request.
 */
async function browserPostAnswer(entry: GalleryEntry, path: string, request: Request): Promise<unknown | null> {
  if (request.method !== "POST") return null;
  if (entry.page === "pay" && path === "/api/v1/orders/payment-view") return galleryPaymentView(entry.scenario);
  if (path === "/api/v1/orders/payment-view") return payingAnswer(entry, path) ?? null;
  if (path === "/api/v1/abandoned-checkouts") return { saved: true };
  if (path === "/api/v1/checkout/gift-cards/balance") return galleryGiftCardBalance(entry.scenario);
  if (!entry.scenario.addressApp) return null;
  const body = (await request.json().catch(() => ({}))) as { id?: string };
  if (path === "/api/v1/address-rules/autocomplete/suggest") return { suggestions: ADDRESS_SUGGESTIONS };
  if (path === "/api/v1/address-rules/autocomplete/resolve") return { address: RESOLVED_ADDRESSES[body.id ?? ""] ?? null };
  return null;
}

/** Finite entries never wrap or invent products after the last identity. */
function catalogProducts(entry: GalleryEntry, count: number, offset = 0): ReturnType<typeof cardProducts> {
  if (entry.scenario.shop) return shopProducts(entry.scenario.shop, count, offset, inBangla(entry), entry.page === "category" ? 1 : null);
  if (entry.scenario.young) {
    return cardProducts(Math.min(count, Math.max(0, (entry.scenario.catalogSize ?? 0) - offset)), offset, { bangla: entry.scenario.locale === "bn" })
      .map((product) => ({ ...product, imageUrl: null, secondaryImageUrl: null, imageAspect: null, rating: null }));
  }
  const total = entry.scenario.catalogSize;
  const bangla = entry.scenario.locale === "bn";
  if (entry.scenario.goodsShelf !== undefined) {
    const goods = goodsShelf();
    return Array.from({ length: count }, (_, index) => cardProduct(goods[(entry.scenario.goodsShelf! * 20 + offset + index) % goods.length]!, { bangla }));
  }
  // The catalogue's worst first: its longest name, highest price and odd photos lead every list.
  if (entry.scenario.extremes && total === undefined) {
    const lead = offset === 0 ? EXTREME_PRODUCT_INDEXES.slice(0, count).map((index) => cardProduct(index, { bangla: entry.scenario.locale === "bn" })) : [];
    return [...lead, ...cardProducts(count - lead.length, offset, { bangla: entry.scenario.locale === "bn" })];
  }
  return cardProducts(total === undefined ? count : Math.min(count, Math.max(0, total - offset)), offset, { bangla: entry.scenario.locale === "bn" });
}

function catalogCollection(entry: GalleryEntry, id: string, presentation: "grid" | "carousel" = "grid") {
  const collection = fixtureCollection(id, presentation);
  if (entry.scenario.catalogSize === undefined) return collection;
  const total = entry.scenario.catalogSize;
  return {
    ...collection,
    products: catalogProducts(entry, collection.config.maxProducts),
    pagination: { page: 1, limit: collection.config.maxProducts, total, totalPages: Math.ceil(total / collection.config.maxProducts) },
  };
}

/** The section data a list of sections reads (homepage, landing and template parts). */
function sectionData(entry: GalleryEntry, sections: readonly StorefrontSection[]) {
  const requests = homeSectionRequests(sections);
  // A type that is private or gone is missing, as the API leaves it out.
  const objects = (requests.objects ?? []).flatMap((request) => fixtureObject(request.typeId, request.limit) ?? []);
  return {
    lists: requests.lists.map((list, index) => ({
      key: list.key,
      products: entry.scenario.shop
        ? shopRow(entry.scenario.shop, Math.min(list.limit, HOME_PRODUCT_LIST_LIMIT), list.source.kind === "on-sale", list.source.kind === "popular" ? 5 : 0, inBangla(entry))
        : catalogProducts(entry, Math.min(list.limit, HOME_PRODUCT_LIST_LIMIT), entry.scenario.catalogSize === undefined ? index * 5 : 0),
      category: list.source.kind === "category" ? { id: list.source.categoryId, name: "Sarees", slug: "sarees", canonicalPath: null } : null,
      collection: list.source.kind === "collection" ? { id: list.source.collectionId, title: "Eid edit" } : null,
    })),
    media: entry.scenario.missingSectionMedia ? [] : [...new Set([...requests.mediaIds, ...objectMediaIds(objects)])].map((id) => shopMedia(id) ?? mediaAsset(id, `Photo: ${id.replace(/-/g, " ")}`)),
    brands: requests.brandLimit > 0 && !entry.scenario.young ? fixtureBrands(requests.brandLimit) : [],
    promotions: requests.promotionIds.map((id) => ({ id, endsAt: "2026-12-31T18:00:00.000Z" })),
    categories: entry.scenario.young ? [] : entry.scenario.shop ? shopCategories(entry.scenario.shop, inBangla(entry)).filter((node) => !node.parentId).slice(0, requests.topCategories ?? 12).map((node) => ({ ...node, description: null, top: true as const })) : [...requests.categoryIds.map(homeCategory), ...FIXTURE_CATEGORY_IDS.slice(0, requests.topCategories ?? 0).map((id) => ({ ...homeCategory(id), top: true as const }))],
    collections: requests.collectionIds.map((id, index) => catalogCollection(entry, id, index % 2 === 0 ? "carousel" : "grid")),
    homeProduct: null,
    objects,
    ...(entry.scenario.noor ? { apps: entry.scenario.noor === "active" ? noorSectionSurfaces(sections, entry.scenario.product) : [] } : {}),
  };
}

function positiveInteger(value: string | null, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function listing(entry: GalleryEntry, search: URLSearchParams) {
  const size = entry.scenario.listing ?? "large";
  const total = [search.get("q"), search.get("search")].includes("zzz-nothing") || size === "empty" ? 0 : entry.scenario.shop ? shopTotal(entry.scenario.shop) : entry.scenario.catalogSize ?? (size === "small" ? 5 : 1240);
  if (search.has("ids")) {
    const products = [...new Set((search.get("ids") ?? "").split(","))].flatMap((id) => {
      const match = /^prod_(\d+)$/.exec(id);
      const index = match ? Number(match[1]) : -1;
      return Number.isSafeInteger(index) && index >= 0 && index < total ? [cardProduct(index, { bangla: entry.scenario.locale === "bn" })] : [];
    }).slice(0, Math.min(60, positiveInteger(search.get("limit"), 20)));
    return { products, pagination: { page: 1, limit: products.length, total: products.length, totalPages: products.length ? 1 : 0 }, facets: [], ratingFacet: [], priceRange: { min: 0, max: 0 } };
  }
  // Match the real listing's default and maximum page sizes (product-list-query.ts).
  const page = positiveInteger(search.get("page"), 1);
  const limit = Math.min(60, positiveInteger(search.get("limit"), 20));
  const offset = (page - 1) * limit;
  const finiteProducts = entry.scenario.catalogSize === undefined ? null : catalogProducts(entry, total);
  const prices = finiteProducts?.map((product) => product.discountedPrice);
  return {
    products: catalogProducts(entry, Math.min(limit, Math.max(0, total - offset)), offset),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    priceRange: prices ? { min: prices.length ? Math.min(...prices) : 0, max: prices.length ? Math.max(...prices) : 0 } : { min: 250, max: 98500 },
    facets: entry.scenario.shop ? (total > 0 ? shopFacets(entry.scenario.shop) : []) : finiteProducts ? [] : size === "large" ? fixtureFacets() : [],
    ratingFacet: finiteProducts
      ? [4, 3, 2, 1].map((min) => ({ min, count: finiteProducts.filter((product) => product.rating && product.rating.average >= min).length }))
      : [{ min: 4, count: 820 }, { min: 3, count: 1010 }, { min: 2, count: 1100 }, { min: 1, count: 1140 }],
  };
}

/** Buyer UI travels with the private cart answer, just as it does in production. */
function checkoutApps(entry: GalleryEntry) {
  if (!entry.scenario.checkoutBuyerUi) return [];
  if (entry.scenario.customer) return customerBlocks(entry.scenario.customer === "protected");
  const kinds = entry.scenario.buyerUiKinds
    ? [
      everyKindBlock("acme.kinds", "cart.page.summary"), everyKindBlock("acme.kinds", "cart.page.below"), everyKindBlock("acme.kinds", "cart.line.after", "line:v3:prod_1:variant:var_1:p:none"),
      // Inside the details form: every kind after the contact fields, a toned banner and a button after delivery.
      everyKindBlock("acme.kinds", "checkout.contact.after"),
      // The drawer's footer crowded by an app's block of every kind (`drawerFooterKinds`): its lines must keep their share.
      ...(entry.scenario.drawerFooterKinds ? [everyKindBlock("acme.kinds", "cart_drawer.footer")] : []),
      { appId: "acme.kinds", releaseId: "gallery", target: "checkout.delivery.after", attributes: [], values: {}, ui: { type: "stack", children: [
        { type: "banner", tone: "warning", title: "Delivery takes 3 days after Eid", text: "Order today to have it before the weekend." },
        { type: "button", label: "See delivery areas", action: { kind: "navigate", to: { kind: "store", path: "/pages/delivery" } } },
      ] } },
    ]
    : [];
  // 120-letter words, English and Bangla: an app's block on the first line and in the summary (`longWords`).
  const long = entry.scenario.longWords
    ? ["cart.line.after", "cart.page.summary"].map((target) => ({
      appId: "acme.long", releaseId: "gallery", target, ...(target === "cart.line.after" ? { lineKey: "line:v3:prod_1:variant:var_1:p:none" } : {}), attributes: [], values: {},
      ui: { type: "stack", children: [
        { type: "banner", tone: "info", title: LONG_WORD_EN, text: LONG_WORD_BN },
        { type: "text", text: `${LONG_WORD_EN} ${LONG_WORD_BN}` },
        { type: "button", label: LONG_WORD_EN, action: { kind: "navigate", to: { kind: "store", path: "/pages/delivery" } } },
      ] },
    }))
    : [];
  return [
    ...kinds,
    ...long,
    {
      appId: "acme.notes", releaseId: "gallery", target: "checkout.contact.after",
      attributes: [{ key: "gift_note", type: "multiline", label: "Gift message", maxLength: 500 }], values: {},
      ui: { type: "field", attribute: "gift_note" },
    },
    {
      appId: "acme.loyalty", releaseId: "gallery", target: "cart.page.summary", attributes: [], values: {},
      ui: { type: "banner", tone: "info", text: "You will earn 120 Nakshi points with this order." },
    },
    // An app's offer row under the kit's line: words beside a button (the lines state's cart holds the kit).
    {
      appId: "acme.offers", releaseId: "gallery", target: "cart.line.after", attributes: [], values: {}, lineKey: GALLERY_KIT.key,
      ui: { type: "columns", children: [
        { type: "stack", children: [{ type: "text", emphasis: "strong", text: "Add a matching blouse piece" }, { type: "text", text: "৳900 with this set, ৳150 off." }] },
        { type: "button", label: "Add to this order", action: { kind: "navigate", to: { kind: "store", path: "/products/blouse-piece" } } },
      ] },
    },
    // A per-line block under the first line: an app's toned badges (the fourth review drew them on a dark line).
    {
      appId: "acme.protection", releaseId: "gallery", target: "cart.line.after", attributes: [], values: {}, lineKey: "line:v3:prod_0:variant:var_0:p:none",
      ui: { type: "stack", direction: "horizontal", children: [{ type: "badge", tone: "warning", text: "Protection eligible" }, { type: "badge", tone: "success", text: "Ships today" }] },
    },
  ];
}

const CUSTOMER_LEARN_MORE = { type: "link", text: "Learn more", to: { kind: "store", path: "/pages/game-protection" } } as const;
const customerBlock = (target: string, ui: unknown, lineKey?: string) => ({
  appId: GALLERY_CUSTOMER.appId, releaseId: "gallery", target, attributes: [], values: {}, ...(lineKey ? { lineKey } : {}), ui,
});

/**
 * The customer's protection app as the theme's release draws it (its `cart.line.after`, `cart.page.summary` and
 * `cart_drawer.footer` blocks), with the general pieces any app has: under the eligible line not yet protected, an
 * amber row (its mark, the offer with Learn more inside its sentence, the price, Add Now); a protected line, nothing
 * (the store's add-on row says it). In the summary and the drawer's footer: an amber "recommended" box with Learn more
 * inside its sentence, or once protected the note on when the Protection ID comes and a green box with Remove. The
 * redeem key takes nothing.
 */
export function customerBlocks(protectedAccount: boolean) {
  const { account, inputKey } = GALLERY_CUSTOMER;
  const learnMore = (sentence: string) => ({ type: "text", text: [{ text: `${sentence} ` }, { text: CUSTOMER_LEARN_MORE.text, to: CUSTOMER_LEARN_MORE.to }] });
  // Each block a stack around its pieces (the release's `ui.view`).
  const summary = protectedAccount
    ? { type: "stack", children: [
      { type: "text", tone: "neutral", text: "Protection ID will be given after order completion." },
      { type: "stack", direction: "horizontal", tone: "success", children: [
        { type: "mark", tone: "success" },
        { type: "text", text: "Your account is protected" },
        { type: "button", label: "Remove", tone: "secondary", action: { kind: "cart", op: "set_line_input", key: inputKey, value: null } },
      ] },
    ] }
    : { type: "stack", children: [{ type: "stack", direction: "horizontal", tone: "warning", children: [
      { type: "mark", tone: "warning" },
      { type: "stack", children: [learnMore(`${GALLERY_CUSTOMER.title} recommended`)] },
    ] }] };
  return [
    ...(protectedAccount ? [] : [customerBlock("cart.line.after", { type: "stack", children: [{ type: "stack", direction: "horizontal", tone: "warning", children: [
      { type: "mark", tone: "warning" },
      // The offer's sentence with Learn more inside it (a text's link piece), in the column that takes the row's room.
      { type: "stack", children: [learnMore("Add Arcade Protection to get lifetime warranty and support.")] },
      { type: "text", text: "\u09F3350", tone: "success", emphasis: "strong" },
      { type: "button", label: "Add Now", tone: "primary", action: { kind: "cart", op: "set_line_input", key: inputKey, value: "lifetime", lineKeys: [account.key] } },
    ] }] }, account.key)]),
    customerBlock("cart.page.summary", summary),
    customerBlock("cart_drawer.footer", summary),
  ];
}

/**
 * The customer app's line input on the account line: its own blocks draw it
 * (`surfaces: []`); before it is answered checkout needs a decision, and
 * declining asks for the buyer's agreement (the prototype's words).
 */
function customerInputs(protectedAccount: boolean) {
  return {
    appId: GALLERY_CUSTOMER.appId,
    inputs: [{
      key: GALLERY_CUSTOMER.inputKey, label: GALLERY_CUSTOMER.title, type: "select", surfaces: [],
      options: [
        { value: "lifetime", label: GALLERY_CUSTOMER.title },
        { value: "declined", label: "No protection", confirm: {
          title: "Continue without Arcade Protection?",
          text: "I agree that I do not need Arcade Protection. If this account is hacked or hijacked from my computer, device, account security issue, or personal security issue, I will be responsible.",
          agree: "I agree and want to continue checkout.",
        } },
      ],
      textRevision: "fedcba9876543210",
      ...(protectedAccount ? {} : { decision: { proceedWith: "declined" } }),
    }],
  };
}

/** One word of 120 letters in English and one in Bangla: an app's words and an add-on's title that cannot wrap. */
const LONG_WORD_EN = "Supercalifragilistic".repeat(6);
const LONG_WORD_BN = "\u09B8\u09C1\u09B0\u0995\u09cd\u09B7\u09BE".repeat(18).slice(0, 120);

/** An add-on row whose title is one 120-letter word, then a Bangla one (`longWords`). */
function longWordAddOns() {
  return [{ appId: "acme.long", title: `${LONG_WORD_EN} ${LONG_WORD_BN}`, amountMinor: 35_000, details: [LONG_WORD_EN, LONG_WORD_BN] }];
}

/**
 * The customer's protected account line: each unit with the app's add-on (৳350), the summary row opening to one entry
 * a unit, as the theme's release writes them (the title, "#n" when the line holds more than one; the note on when the
 * Protection ID comes is the app's block, never a frozen detail).
 */
function customerAddOns(units: number) {
  const name = GALLERY_CUSTOMER.account.line.name;
  return [{
    appId: GALLERY_CUSTOMER.appId, title: GALLERY_CUSTOMER.title, amountMinor: GALLERY_CUSTOMER.protectionMinor * units,
    details: Array.from({ length: units }, (_, index) => units > 1 ? `${name} #${index + 1}` : name),
  }];
}

/** A customer line's unit price as the store checks it (with its add-on once protected), or null for another line. */
function customerUnitPrice(entry: GalleryEntry, variantId: string): number | null {
  const { account, redeem, protectionMinor } = GALLERY_CUSTOMER;
  if (!entry.scenario.customer) return null;
  if (variantId === account.variantId) return account.price + (entry.scenario.customer === "protected" ? protectionMinor / 100 : 0);
  return variantId === redeem.variantId ? redeem.price : null;
}

/** A store that delivers in Bangladesh (and the United Kingdom, where it sells there): two delivery rates whose zone serves every address there. */
function deliveringMethods(entry: GalleryEntry) {
  const countries = (entry.scenario.addressApp ? ["BD", "GB"] : ["BD"]).map((code) => ({ code, entire: true }));
  return fixtureShippingMethods().map((method) => ({ ...method, kind: "delivery" as const, countries }));
}

const TONES = ["neutral", "info", "success", "warning", "critical"] as const;

/**
 * Every buyer UI node kind and tone an app may draw, as one block per target
 * (`buyerUiKinds`): the rendered tests check each against the colour table.
 */
function everyKindBlock(appId: string, target: string, lineKey?: string) {
  return {
    appId, releaseId: "gallery", target, attributes: [], values: {}, ...(lineKey ? { lineKey } : {}),
    ui: {
      type: "stack", children: [
        { type: "heading", text: "Protection for this order" },
        { type: "text", text: "Covers accidental damage for a year." },
        { type: "stack", direction: "horizontal", children: TONES.map((tone) => ({ type: "badge", tone, text: `${tone} badge` })) },
        ...TONES.map((tone) => ({ type: "banner", tone, title: `A ${tone} banner`, text: "Read this before you place the order." })),
        // A toned row of each tone: its mark, toned words and (the warning one) an action on its surface.
        ...TONES.map((tone) => ({ type: "stack", direction: "horizontal", tone, children: [
          { type: "mark", tone }, { type: "text", tone, text: `A ${tone} row` },
          ...(tone === "warning" ? [{ type: "button", label: "Add now", action: { kind: "navigate", to: { kind: "store", path: "/pages/protection" } } }] : []),
        ] })),
        { type: "text", emphasis: "mono", text: "XXX-XXX-XXX" },
        { type: "key-value", items: [{ label: "Plan", value: "One year" }, { label: "Price", value: 350 }] },
        { type: "link", text: "Read the terms", to: { kind: "store", path: "/pages/terms" } },
        { type: "button", label: "Add protection", action: { kind: "navigate", to: { kind: "store", path: "/pages/protection" } } },
        { type: "disclosure", summary: "What is covered", children: [{ type: "text", text: "Screens, water and drops." }] },
        { type: "divider" },
      ],
    },
  };
}

/** A protection app's line input: checkout needs a decision, and declining asks for the buyer's agreement (`lineStates`). */
const PROTECTION_INPUTS = {
  appId: "acme.protect",
  inputs: [{
    key: "plan", label: "Protection plan", type: "select",
    options: [
      { value: "one_year", label: "1 year" },
      { value: "declined", label: "No protection", confirm: { title: "Continue without protection?", text: "I accept the risk of damage in transit.", agree: "I agree and continue" } },
    ],
    textRevision: "0123456789abcdef",
    decision: { proceedWith: "declined" },
  }],
};

/** Recorded reads nothing answered (gallery index "missing reads"). */
export const unansweredReads = new Map<string, Set<string>>();

function answer(entry: GalleryEntry, path: string, search: URLSearchParams): unknown {
  // The account's pages: the signed-in buyer's own reads (gallery/account.ts).
  const paying = payingAnswer(entry, path);
  if (paying !== undefined) return paying;
  if ((GALLERY_ACCOUNT_PAGES as readonly string[]).includes(entry.page) || entry.page === "paying-account-order") {
    const own = galleryAccountAnswer(path.replace(/^\/api\/v1/, ""));
    if (own !== undefined) return own;
  }
  const theme = entryTheme(entry);
  if (path === "/api/v1/storefront/layout") return layout(entry);
  if (path === "/api/v1/storefront/homepage") {
    return { seo: { homepageTitle: null, homepageMetaDescription: null }, sections: sectionData(entry, theme.pages.home) };
  }
  const landing = /^\/api\/v1\/storefront\/landing\/([^/]+)$/.exec(path);
  if (landing) return { sections: sectionData(entry, theme.pages.landing[decodeURIComponent(landing[1]!)]?.sections ?? []) };
  const template = /^\/api\/v1\/storefront\/template\/([^/]+)$/.exec(path);
  if (template) {
    const kind = template[1] as keyof StorefrontThemeDocument["pages"]["templates"];
    return { sections: sectionData(entry, theme.pages.templates[kind]?.sections ?? []) };
  }
  if (path === "/api/v1/shipping-methods") return { shippingMethods: entry.scenario.delivering ? deliveringMethods(entry) : fixtureShippingMethods() };
  if (path === "/api/v1/checkout/config") {
    const gateways = entry.page === "pay" ? GALLERY_ONLINE_GATEWAYS : entry.scenario.good !== undefined ? [{ id: "cod", name: "Cash on delivery", countries: ["BD"] }, ...GALLERY_ONLINE_GATEWAYS] : entry.scenario.checkout === "no-cod" ? [] : [{ id: "cod", name: "Cash on delivery", countries: ["BD"] }];
    if (entry.scenario.paying) return { ...payingCheckoutConfig(entry), checkoutReadiness: { status: "ready", issues: [], hasActiveShippingMethod: true, hasActiveDeliveryHierarchy: true } };
    // A store that delivers: a Bangladesh zone serves every address and a city has its thanas, so Place order is on.
    // A store that asks for its terms to be accepted (`requireTerms`): the required box, not the sentence.
    const terms = entry.scenario.requireTerms ? { requireTermsAcceptance: true } : {};
    return entry.scenario.delivering ? { gateways, discountCodesLive: true, ...terms, checkoutReadiness: { status: "ready", issues: [], hasActiveShippingMethod: true, hasActiveDeliveryHierarchy: true } } : { gateways, discountCodesLive: true, ...terms };
  }
  if (path === "/api/v1/products/compare") return galleryComparison((search.get("ids") ?? "").split(",").filter(Boolean), entry.scenario.locale === "bn");
  if (path === "/api/v1/articles") return galleryArticles(entry.scenario, positiveInteger(search.get("page"), 1), positiveInteger(search.get("limit"), 12));
  if (path.startsWith("/api/v1/articles/slug/")) return galleryArticle(entry.scenario);
  if (path === "/api/v1/products/recommendations") {
    const limit = Math.min(positiveInteger(search.get("limit"), 8), 20);
    const sources = new Set((search.get("productIds") ?? "").split(",").filter(Boolean));
    if (entry.scenario.shop) return { reason: "popular", products: shopRow(entry.scenario.shop, limit, false, 2, inBangla(entry)) };
    const products = entry.scenario.catalogSize === undefined
      ? cardProducts(limit, 3, { bangla: entry.scenario.locale === "bn" })
      : catalogProducts(entry, entry.scenario.catalogSize).filter((product) => !sources.has(product.id)).slice(0, limit);
    return { reason: sources.size ? "also_bought" : "popular", products };
  }
  // "Show more" under the reviews: the next page of them, under other names.
  const reviews = /^\/api\/v1\/products\/([^/]+)\/reviews$/.exec(path);
  if (reviews) {
    const index = Number(/^prod_(\d+)$/.exec(decodeURIComponent(reviews[1]!))?.[1] ?? Number.NaN);
    const first = Number.isSafeInteger(index) ? productDetail(index, { bangla: entry.scenario.locale === "bn" }).product.reviews : null;
    const page = positiveInteger(search.get("cursor")?.replace("page", "") ?? null, 1);
    return first ? { ...first, items: first.items.map((item) => ({ ...item, id: `${item.id}_${page}`, reply: null })), nextCursor: page < 3 ? `page${page + 1}` : null } : undefined;
  }
  const product = /^\/api\/v1\/products\/([^/]+)$/.exec(path);
  if (product && entry.scenario.shop) {
    return shopProductPage(entry.scenario.shop, decodeURIComponent(product[1]!), inBangla(entry));
  }
  if (product) {
    const index = fixtureProductIndexOf(decodeURIComponent(product[1]!));
      const good = index === null ? null : goodOf(index);
      if (index === null || (!good && !entry.scenario.young && index >= (entry.scenario.catalogSize ?? 1240))) return undefined;
      const detail = withGalleryOffers(productDetail(index, { bangla: entry.scenario.locale === "bn" }), good?.kind === "set" ? { ...entry.scenario, offers: "own-set" } : entry.scenario);
    if (entry.scenario.productContent) {
      return { ...detail, product: { ...detail.product, contentBlocks: [
        { id: "pcb_story", type: "rich-text", version: 1, placement: "after-description", settings: { title: "Made with care", html: "<p>Each motif is woven into the fabric on a pit loom, then checked before packing.</p>" } },
        { id: "pcb_features", type: "feature-list", version: 1, placement: "after-description", settings: { heading: "Materials and care", style: "cards", items: [{ title: "Cotton-silk blend", text: "Lightweight cloth with a soft drape." }, { title: "Dry clean", text: "Protect the woven motifs with gentle professional cleaning." }] } },
        { id: "pcb_faq", type: "faq", version: 1, placement: "before-reviews", settings: { heading: "Before you choose", items: [{ question: "Is the blouse stitched?", answer: "The matching blouse piece is unstitched so your tailor can adjust the fit." }] } },
      ] satisfies import("../lib/api").ProductPageContentBlock[] } };
    }
    if (!entry.scenario.productInfo) return detail;
    const labels = entry.scenario.locale === "bn"
      ? ["মাপ ও উপাদান", "যত্নের নির্দেশনা", "ডেলিভারি ও বিনিময়", "প্যাকেজে যা থাকছে", "হাতে তৈরির বিস্তারিত"]
      : entry.scenario.locale === "ar"
        ? ["المقاسات والخامات", "تعليمات العناية", "التوصيل والاستبدال", "محتويات العبوة", "تفاصيل الحرفة"]
        : ["Size and materials", "Care instructions", "Delivery and exchanges", "What's in the package", "How it is made"];
    const panels = [
      ["sizing", "<p>Length: 5.5 metres. Width: 1.2 metres. The handwoven cotton-silk fabric may vary slightly between pieces.</p>"],
      ["care", "<p>Dry clean only. Store folded in a breathable cotton bag, away from direct sunlight.</p>"],
      ["delivery", "<p>Available delivery options and their charges are shown at checkout. Review the store's exchange policy before ordering.</p>"],
      ["package", "<p>One saree and its matching unstitched blouse piece, protected in recyclable wrapping.</p>"],
      ["craft", "<p>Woven on a pit loom in Narayanganj. Each motif is inserted by hand over several weeks.</p>"],
    ].slice(0, entry.scenario.productInfo === "dense-tabs" ? 5 : 2)
      .map(([id, content], index) => ({ id: id!, title: labels[index]!, content: content! }));
    const description = entry.scenario.productInfo === "dense-tabs" ? [
      "<p>This Jamdani saree is woven in Narayanganj using a cotton-silk blend chosen for its soft drape and subtle sheen. The weave feels light against the skin while holding enough structure to make clean pleats for a full day of wear.</p>",
      "<p>The floral motifs are inserted by hand as the cloth grows on the loom. A weaver works each small group of threads into the ground fabric instead of printing or embroidering a pattern onto a finished length, giving the design its distinctive floating appearance.</p>",
      "<p>Each piece takes several weeks to complete, with the pace depending on the density of the border and the larger motifs across the body. Small differences in spacing and texture are part of this process; the photographs show the overall design rather than an identical placement on every piece.</p>",
      "<p>The saree measures approximately 5.5 metres long and 1.2 metres wide. It includes a matching unstitched blouse piece so you can choose your own neckline, sleeve length and fit with a local tailor. Please check the sizing panel before arranging alterations.</p>",
      "<p>The bottle-green ground is paired with a restrained contrast border that can be dressed up with gold jewellery or worn with simple silver pieces. Indoor lighting and individual screens can change the appearance of the colour, so use both the close-up and full-length photographs when choosing.</p>",
      "<p>For the first wear, gently air the saree in a shaded room and let any packing folds relax. Avoid pulling at a raised motif or loose end; a tailor familiar with handwoven cloth can secure a thread without disturbing the surrounding weave.</p>",
      "<p>Dry cleaning is recommended to protect the silk content and the hand-inserted motifs. Tell your cleaner that the cloth is handwoven, and ask them to test any treatment on an inconspicuous area before applying it across the saree. Do not use bleach or a tumble dryer.</p>",
      "<p>Store the clean, dry saree in a breathable cotton bag away from direct sunlight. Refold it occasionally along different lines to avoid leaving a permanent crease, and keep heavy jewellery or sharp accessories separate so they cannot catch on the fabric.</p>",
      "<p>Before dispatch, the folded cloth is checked for visible damage and packed with its blouse piece. Delivery methods, current charges and the final payable amount are shown at checkout. Review the store's published exchange policy before removing labels or making alterations.</p>",
    ].join("") : detail.product.description;
    return { ...detail, product: { ...detail.product, description, additionalInfo: panels } };
  }
  const category = /^\/api\/v1\/categories\/([^/]+)\/products$/.exec(path);
  if (category) {
    return {
      ...listing(entry, search),
      category: entry.scenario.shop ? shopCategory(entry.scenario.shop, inBangla(entry), 1) : categoryDetail(decodeURIComponent(category[1]!)),
      // Four of each sub-category's own products (categoryDetail's children), as the API samples them.
      shelfProducts: catalogProducts(entry, 16, entry.scenario.catalogSize === undefined ? 3 : 0).map((product, index) => ({ ...product, subcategoryId: `cat-0-${Math.floor(index / 4)}` })),
    };
  }
  if (path === "/api/v1/collections/directory") {
    return { collections: categoryTree(entry).nodes.slice(0, 8).map((node, index) => ({ id: `col-${index}`, name: node.name, canonicalPath: `/collections/col-${index}`, productCount: 4 + index, imageUrl: node.imageUrl ?? null, imageAlt: null })) };
  }
  const collection = /^\/api\/v1\/collections\/([^/]+)$/.exec(path);
  if (collection) {
    const value = catalogCollection(entry, decodeURIComponent(collection[1]!));
    const list = listing(entry, search);
    return { ...value, ...list, collection: { ...value, products: list.products, pagination: list.pagination }, categories: value.categories };
  }
  const brand = /^\/api\/v1\/brands\/([^/]+)(?:\/products)?$/.exec(path);
  if (brand) {
    const record = fixtureBrands(24).find((each) => each.slug === decodeURIComponent(brand[1]!)) ?? fixtureBrands(1)[0]!;
    return {
      ...listing(entry, search),
      brand: { ...record, description: "Official partner since 2019. Every device carries the brand warranty.", metaTitle: null, metaDescription: null, noIndex: false, excludeFromSitemap: false, layout: null, createdAt: null, updatedAt: null },
    };
  }
  if (path === "/api/v1/products") return listing(entry, search);
  // Search as you type; "honye" is corrected, as the shop's search does.
  if (path === "/api/v1/search") {
    const typed = (search.get("q") ?? "").toLocaleLowerCase();
    const word = typed === "honye" ? "honey" : typed;
    const fits = (name: string) => name.toLocaleLowerCase().includes(word);
    const products = catalogProducts(entry, 24).filter((each) => fits(each.name)).map((each) => ({ ...each, imageAlt: null })).slice(0, 8);
    const categories = (categoryTree(entry).nodes as Array<{ id: string; name: string; slug: string }>).filter((each) => fits(each.name)).slice(0, 4);
    return { products, categories, pages: fits("Returns and refunds") ? [{ id: "page-returns", title: "Returns and refunds", slug: "returns" }] : [], correctedQuery: word === typed ? null : word };
  }
  const page = /^\/api\/v1\/(?:storefront\/)?pages\/(?:slug\/)?([^/]+)$/.exec(path);
  if (page) return { page: fixturePage(decodeURIComponent(page[1]!), entry.scenario.locale === "bn") };
  if (path === "/api/v1/locations/zones") return DHAKA_THANAS.map(place);
  if (path === "/api/v1/locations/areas") return [];
  if (path === "/api/v1/locations/cities") return DISTRICTS.map(place);
  // A Bangla store's checkout speaks Bangla, as the API serves a store's one checkout language; any other has none saved.
  if (path === "/api/v1/checkout-languages/active") return { language: entry.scenario.locale === "bn" ? { id: "bn", name: "বাংলা", code: "bn", languageData: BANGLA_CHECKOUT_LANGUAGE_DATA, fieldVisibility: { showOrderNotesField: true, showAreaField: true }, isActive: true, isDefault: true } : null };
  if (path === "/api/v1/navigation/categories") return categoryTree(entry);
  if (path === "/api/v1/navigation") return entry.scenario.young ? [] : fixtureMenu();
  const rules = /^\/api\/v1\/address-rules\/([A-Z]{2})$/.exec(path);
  if (rules) {
    return {
      countryCode: rules[1], format: "%N%n%O%n%A%n%D%n%C %Z", rows: [["name"], ["line1"], ["line2"], ["dependentLocality"], ["locality", "postalCode"]],
      allowedFields: ["name", "line1", "line2", "dependentLocality", "locality", "postalCode"], requiredFields: ["name", "line1", "locality"], upperFields: [],
      postalCodePattern: "\\d{4}", postalCodeExamples: ["1000", "1205"],
      labels: { adminArea: "district", locality: "city", dependentLocality: "suburb", postalCode: "postal" }, adminAreas: [],
    };
  }
  if (path === "/api/v1/categories") return { categories: categoryTree(entry).nodes.slice(0, 18).map((node) => ({ ...node, description: null, metaTitle: null, metaDescription: null, createdAt: null })) };
  return undefined;
}

function record(entry: GalleryEntry, path: string) {
  const reads = unansweredReads.get(entry.id) ?? new Set<string>();
  reads.add(path);
  unansweredReads.set(entry.id, reads);
}

/** The cart check for a seeded cart: every line is priced as sent and in stock, except the fixture's sold-out products. */
/** The fixture store's one code: a tenth off the items. Any other is refused in the API's words. */
const GALLERY_CODE = "SAVE10";

/** What the buyer's codes do to these lines, as the cart check and the quote both answer it. */
function fixtureDiscounts(codes: readonly string[], lines: ReadonlyArray<{ minor: number }>) {
  const shares = lines.map(({ minor }) => codes.includes(GALLERY_CODE) ? Math.round(minor / 10) : 0);
  const minor = shares.reduce((sum, share) => sum + share, 0);
  return {
    minor, shares,
    discounts: minor > 0 ? [{ promotionId: "promo_gallery", title: "10% off", code: GALLERY_CODE, amount: minor / 100, shippingAmount: 0 }] : [],
    rejectedCodes: codes.filter((code) => code !== GALLERY_CODE).map((code) => ({ code, reason: "not_found", message: "This discount code is not valid." })),
  };
}

async function cartValidation(entry: GalleryEntry, request: Request) {
  const body = (await request.clone().json().catch(() => null)) as { discountCodes?: string[]; items?: Array<{ cartKey?: string | null; productId: string; variantId: string; quantity: number; price?: number; productName?: string | null; variantLabel?: string | null }> } | null;
  // A line sent without its price ("Buy now") gets today's, as the store's own check answers it.
  const items = (body?.items ?? []).map((item) => ({ ...item, price: item.price ?? cardProduct(Number(/^prod_(\d+)$/.exec(item.productId)?.[1] ?? 0), { bangla: entry.scenario.locale === "bn" }).discountedPrice }));
  const issues = items.flatMap((item, index) => fixtureProductSoldOut(item.productId)
    ? [{ index, cartKey: item.cartKey ?? null, productId: item.productId, variantId: item.variantId, code: "quantity_unavailable", action: "remove", message: "Out of stock", productName: item.productName ?? null, variantLabel: item.variantLabel ?? null, requestedQuantity: item.quantity, availableQuantity: 0 }]
    : []);
  // A line the check takes issue with is priced into nothing.
  const off = fixtureDiscounts(body?.discountCodes ?? [], items.map((item, index) => ({ minor: issues.some((issue) => issue.index === index) ? 0 : Math.round(item.price * 100) * item.quantity })));
  const lineStates = entry.scenario.lineStates === true;
  const customer = entry.scenario.customer;
  const account = (item: { variantId: string }) => customer !== undefined && item.variantId === GALLERY_CUSTOMER.account.variantId;
  const protectedUnits = customer === "protected" ? items.filter(account).reduce((sum, item) => sum + item.quantity, 0) : 0;
  return {
    valid: issues.length === 0,
    issues,
    ...(lineStates ? { lineInputs: [PROTECTION_INPUTS] } : customer ? { lineInputs: [customerInputs(customer === "protected")] } : {}),
    // The customer's protected accounts: one summary row for the app's add-on, opening to an entry a unit.
    ...(protectedUnits > 0 ? { addOns: { rows: customerAddOns(protectedUnits) } } : entry.scenario.longWords ? { addOns: { rows: longWordAddOns() } } : {}),
    items: items.map((item, index) => ({
      ...(lineStates && item.productId === "prod_0" ? { lineInputs: ["acme.protect.plan"] } : {}),
      ...(account(item) ? { lineInputs: [`${GALLERY_CUSTOMER.appId}.${GALLERY_CUSTOMER.inputKey}`] } : {}),
      // A store kit, one line: an app's add-on priced once per kit (never per item), in its unit price.
      ...(item.variantId === GALLERY_KIT.variantId ? { adjustments: [GALLERY_KIT.addOn] } : {}),
      ...(account(item) && customer === "protected" ? { adjustments: [{ key: "_adjustment", label: GALLERY_CUSTOMER.title, displayValue: "Lifetime warranty and support", price: GALLERY_CUSTOMER.protectionMinor / 100, priceMinor: GALLERY_CUSTOMER.protectionMinor, appId: GALLERY_CUSTOMER.appId }] } : {}),
      index, cartKey: item.cartKey ?? null, productId: item.productId, variantId: item.variantId, quantity: item.quantity,
      unitPrice: customerUnitPrice(entry, item.variantId) ?? (item.variantId === GALLERY_KIT.variantId ? GALLERY_KIT.price + GALLERY_KIT.addOn.price : item.price), productName: item.productName ?? "", variantLabel: item.variantLabel ?? null, freeDelivery: false,
      availableQuantity: fixtureProductSoldOut(item.productId) ? 0 : 12, productImageMediaId: null, productImage: null, fulfillmentKind: "physical", fulfillmentType: null,
    })),
    subtotal: items.reduce((sum, item) => sum + item.price * item.quantity, 0),
    hasFreeDeliveryProduct: false,
    requiresDeliveryMethod: true,
    requiresShipping: true,
    allowedPaymentMethods: ["cod"],
    // The cart page's discounts ride the check.
    ...(body?.discountCodes ? { discount: { totalDiscount: off.minor / 100, bundleDiscountAmount: 0, bundles: [], discounts: off.discounts, offers: [], rejectedCodes: off.rejectedCodes, lineDiscounts: off.shares.map((discountMinor, index) => ({ index, discountMinor })) } } : {}),
  };
}

/**
 * The cart's authoritative total (the order API's tax quote): every line at
 * its fixture product's price, the chosen delivery option's fee, the buyer's
 * code and no tax. Without it the cart page only ever shows its "couldn't update
 * the total" failure.
 */
async function taxQuote(entry: GalleryEntry, request: Request) {
  const body = (await request.clone().json().catch(() => null)) as {
    items?: Array<{ cartKey?: string; productId: string; variantId: string; quantity: number; productName?: string; variantLabel?: string }>;
    shippingMethodId?: string;
    discountCodes?: string[];
  } | null;
  const bangla = entry.scenario.locale === "bn";
  const items = (body?.items ?? []).map((item, index) => {
    const productIndex = Number(/^prod_(\d+)$/.exec(item.productId)?.[1]);
    const product = Number.isSafeInteger(productIndex) ? cardProduct(productIndex, { bangla }) : null;
    return {
      cartKey: item.cartKey ?? `line-${index}`, productId: item.productId, variantId: item.variantId, quantity: item.quantity,
      unitPrice: customerUnitPrice(entry, item.variantId) ?? (item.variantId === GALLERY_KIT.variantId ? GALLERY_KIT.price + GALLERY_KIT.addOn.price : product?.discountedPrice ?? 0), productName: item.productName ?? product?.name ?? item.productId, variantLabel: item.variantLabel ?? null,
      fulfillmentType: null, properties: [], propertiesPriceMinor: 0, propertiesHash: "none",
    };
  });
  const method = fixtureShippingMethods().find((candidate) => candidate.id === body?.shippingMethodId) ?? null;
  const subtotalMinor = items.reduce((sum, item) => sum + Math.round(item.unitPrice * 100) * item.quantity, 0);
  const shippingMinor = method ? method.fee * 100 : 0;
  const off = fixtureDiscounts(body?.discountCodes ?? [], items.map((item) => ({ minor: Math.round(item.unitPrice * 100) * item.quantity })));
  const totalMinor = subtotalMinor + shippingMinor - off.minor;
  return {
    valid: true, quoteFingerprint: "taxq_galleryfixturequote001",
    discounts: off.discounts, offers: [], rejectedCodes: off.rejectedCodes,
    displayLabel: "VAT", pricesIncludeTax: false, shippingTaxed: false, currencyCode: "BDT", decimalPlaces: 2, settingsVersion: 1,
    subtotalMinor, subtotalAmount: subtotalMinor / 100, shippingMinor, shippingAmount: shippingMinor / 100,
    discountMinor: off.minor, discountAmount: off.minor / 100, taxMinor: 0, taxAmount: 0, totalMinor, totalAmount: totalMinor / 100,
    shippingMethod: method ? { id: method.id, name: method.name, description: method.description, expectedDelivery: method.expectedDelivery, baseAmountMinor: shippingMinor, feeWaived: false } : null,
    deliveryMethodKind: method ? "delivery" : null, requiresShipping: method !== null, pickup: null,
    allowedPaymentMethods: entry.scenario.checkout === "no-cod" ? [] : ["cod"],
    due: { type: "full", nowMinor: totalMinor, now: totalMinor / 100, onDeliveryMinor: 0, onDelivery: 0, laterMinor: 0, later: 0 }, noPaymentMethod: entry.scenario.checkout === "no-cod" ? { reason: "store", atLeast: null, atMost: null } : null,
    ...(entry.scenario.paying ? payingQuoteFacts(entry, totalMinor) : {}),
    items,
    // The customer's protected accounts: the add-on's summary row, as the cart check answers it.
    ...(entry.scenario.customer === "protected" ? { addOns: customerAddOns(items.filter((item) => item.variantId === GALLERY_CUSTOMER.account.variantId).reduce((sum, item) => sum + item.quantity, 0)) } : entry.scenario.longWords ? { addOns: longWordAddOns() } : {}),
    // The quote carries the apps' buyer UI, as the API's does.
    buyerUi: checkoutApps(entry),
  };
}

/** The fixture store's one storefront context (any browser's), and the cart each entry last put in it. */
const GALLERY_CONTEXT_ID = "asc_galleryfixturectx000";
const GALLERY_CONTEXT_TOKEN = "sbt_galleryfixturecontexttoken00000000000000000";
const galleryContextCarts = new WeakMap<GalleryEntry, object>();

/** Answers one request the storefront sent to the fixture API origin. */
export async function answerFixtureApi(entry: GalleryEntry, request: Request): Promise<Response> {
  const url = new URL(request.url);
  url.pathname = apiPath(url.pathname);
  const json = { "Content-Type": "application/json" };
  // The buyer's storefront context: one fixture context, its checkout steps answered from the posted cart.
  if (url.pathname === "/api/v1/storefront/agent-contexts/browser" && request.method === "POST") {
    return new Response(envelope({ context: { id: GALLERY_CONTEXT_ID, revision: 1 }, token: GALLERY_CONTEXT_TOKEN }), { status: 201, headers: json });
  }
  const contextStep = /^\/api\/v1\/storefront\/agent-contexts\/asc_[A-Za-z0-9_-]{20}(\/state|\/checkout\/(?:check|quote))?$/.exec(url.pathname)?.[1];
  if (contextStep === "/checkout/check" && request.method === "POST") {
    if (entry.scenario.slowCheckMs) await new Promise((done) => setTimeout(done, entry.scenario.slowCheckMs));
    return new Response(envelope({ ...await cartValidation(entry, request), buyerUi: checkoutApps(entry), contextRevision: 1 }), { headers: json });
  }
  if (contextStep === "/state" && request.method === "PUT") {
    galleryContextCarts.set(entry, await request.json().catch(() => ({})) as object);
    return new Response(envelope({ id: GALLERY_CONTEXT_ID, revision: 1 }), { headers: json });
  }
  if (contextStep === "/checkout/quote" && request.method === "POST") {
    const synced = galleryContextCarts.get(entry) ?? null;
    return new Response(envelope({ ...await taxQuote(entry, new Request(request.url, { method: "POST", body: JSON.stringify({ ...synced, ...await request.json() as object }) })), contextRevision: 1 }), { headers: json });
  }
  if (url.pathname === "/api/v1/auth/token") {
    return new Response(envelope({ token: "gallery-token", expiresIn: 3600 }), { headers: json });
  }
  if (url.pathname === "/api/v1/storefront/batch") {
    const parts = url.searchParams.getAll("r").map((part) => {
      const partUrl = new URL(part, url.origin);
      partUrl.pathname = apiPath(partUrl.pathname);
      const data = answer(entry, partUrl.pathname, partUrl.searchParams);
      if (data === undefined) {
        record(entry, partUrl.pathname);
        return { status: 404, body: "{}", contentType: "application/json" };
      }
      return { status: 200, body: envelope(data), contentType: "application/json" };
    });
    return new Response(envelope({ parts }), { headers: json });
  }
  // The theme editor's sample pages: a live preview whose draft is the entry's theme.
  if (url.pathname === "/api/v1/storefront/theme-preview/resolve" && request.method === "POST") {
    const preview = { theme: entryTheme(entry), draftRevision: 1, basePublishedRevision: 1, expiresAt: "2099-01-01T00:00:00.000Z", brand: layout(entry).brand };
    return new Response(envelope(preview), { headers: json });
  }
  const posted = await browserPostAnswer(entry, url.pathname, request);
  if (posted !== null) return new Response(envelope(posted), { headers: json });
  const data = answer(entry, url.pathname, url.searchParams);
  if (data === undefined) {
    record(entry, `${request.method} ${url.pathname}`);
    return new Response(JSON.stringify({ success: false, error: { code: "not_found", message: "Not in the gallery fixtures" } }), { status: 404, headers: json });
  }
  return new Response(envelope(data), { headers: json });
}
