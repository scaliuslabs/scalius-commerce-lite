/**
 * What the gallery server (scripts/gallery-server.mjs) asks of the gallery:
 * the entries, how to render one (which real page, at which URL, with which
 * request runtime), the fixture API and the fixture images.
 *
 * Dev and test only. Nothing in the production build imports this folder,
 * and a production build refuses to evaluate it.
 */
import { resolveStorefrontTheme } from "@scalius/shared/storefront-theme";
import { entryTheme, galleryApiBase, galleryStoreShape, unansweredReads } from "./api";
import { galleryEntries, galleryEntry, GALLERY_ACCOUNT_PAGES, type GalleryEntry, type GalleryPage } from "./entries";
import { GALLERY_ACCOUNT_SESSION, GALLERY_CLAIM, GALLERY_PAID_ORDER_ID, GALLERY_THREAD_ID } from "./account";
import { getOrderReceiptCookieName } from "../lib/order-receipt-cookie";
import { galleryCartSeed } from "./cart-seed";
import { installGalleryListingApp } from "./listing-app-extension";
import { installGalleryChromeApps } from "./chrome-app-extension";

// The gallery's own listing app answers as a bundled app (listing-app.tsx), and its theme app for buyer pages (chrome-app.ts).
installGalleryListingApp();
installGalleryChromeApps();
import { PRODUCT_SCENARIO_SLUGS, setFixtureOrigin } from "./fixtures";

if (import.meta.env.PROD) {
  throw new Error("The storefront gallery is dev and test only.");
}

const SAMPLE_PAGE = "/src/pages/theme-preview/sample/[page].astro";

/** Each gallery page: its module, URL and route params, and (`form`) a form the request posts there. */
const PAGES: Record<GalleryPage, { module: string; path: (entry: GalleryEntry) => string; params: (entry: GalleryEntry) => Record<string, string>; form?: () => string }> = {
  home: { module: "/src/pages/index.astro", path: () => "/", params: () => ({}) },
  landing: { module: "/src/pages/pages/[slug].astro", path: () => "/pages/eid-sale", params: () => ({ slug: "eid-sale" }) },
  product: {
    module: "/src/pages/products/[slug].astro",
    path: (entry) => `/products/${PRODUCT_SCENARIO_SLUGS[entry.scenario.product ?? "fashion"]}`,
    params: (entry) => ({ slug: PRODUCT_SCENARIO_SLUGS[entry.scenario.product ?? "fashion"] }),
  },
  category: { module: "/src/pages/categories/[slug].astro", path: () => "/categories/women", params: () => ({ slug: "women" }) },
  collection: { module: "/src/pages/collections/[id].astro", path: () => "/collections/col-eid", params: () => ({ id: "col-eid" }) },
  brand: { module: "/src/pages/brands/[slug].astro", path: () => "/brands/samsung", params: () => ({ slug: "samsung" }) },
  search: {
    module: "/src/pages/search/index.astro",
    path: (entry) => `/search?q=${entry.scenario.listing === "empty" ? "zzz-nothing" : "saree"}`,
    params: () => ({}),
  },
  cart: { module: "/src/pages/cart.astro", path: () => "/cart", params: () => ({}) },
  page: { module: "/src/pages/[slug].astro", path: () => "/returns", params: () => ({ slug: "returns" }) },
  "sample-checkout": { module: SAMPLE_PAGE, path: () => "/theme-preview/sample/checkout", params: () => ({ page: "checkout" }) },
  "sample-receipt": { module: SAMPLE_PAGE, path: () => "/theme-preview/sample/receipt", params: () => ({ page: "receipt" }) },
  "sample-account": { module: SAMPLE_PAGE, path: () => "/theme-preview/sample/account", params: () => ({ page: "account" }) },
  account: { module: "/src/pages/account.astro", path: () => "/account", params: () => ({}) },
  "account-inbox": { module: "/src/pages/account/inbox/index.astro", path: () => "/account/inbox", params: () => ({}) },
  "account-order": { module: "/src/pages/account/orders/[id].astro", path: () => `/account/orders/${GALLERY_CLAIM.orderId}`, params: () => ({ id: GALLERY_CLAIM.orderId }) },
  "account-order-paid": { module: "/src/pages/account/orders/[id].astro", path: () => `/account/orders/${GALLERY_PAID_ORDER_ID}`, params: () => ({ id: GALLERY_PAID_ORDER_ID }) },
  "account-profile-remove-address": { module: "/src/pages/account/profile.astro", path: () => "/account/profile", params: () => ({}) },
  "account-profile-remove-card": { module: "/src/pages/account/profile.astro", path: () => "/account/profile", params: () => ({}) },
  "account-warranty-claim-form": { module: "/src/pages/account/warranties.astro", path: () => "/account/warranties?claim=wty_gallery_open01", params: () => ({}) },
  "account-thread": { module: "/src/pages/account/inbox/[id].astro", path: () => `/account/inbox/${GALLERY_THREAD_ID}`, params: () => ({ id: GALLERY_THREAD_ID }) },
  "account-profile": { module: "/src/pages/account/profile.astro", path: () => "/account/profile", params: () => ({}) },
  "account-profile-dialog": { module: "/src/pages/account/profile.astro", path: () => "/account/profile", params: () => ({}) },
  // The profile as the store answers a details form posted with no name: the dialog drawn open, the name field invalid
  // with its message (the page's own error state, drawn by the server).
  "account-profile-error": { module: "/src/pages/account/profile.astro", path: () => "/account/profile", params: () => ({}), form: () => "intent=details&name=" },
  "account-reviews": { module: "/src/pages/account/reviews.astro", path: () => "/account/reviews", params: () => ({}) },
  "account-gift-cards": { module: "/src/pages/account/gift-cards.astro", path: () => "/account/gift-cards", params: () => ({}) },
  "account-downloads": { module: "/src/pages/account/downloads.astro", path: () => "/account/downloads", params: () => ({}) },
  "account-warranties": { module: "/src/pages/account/warranties.astro", path: () => "/account/warranties", params: () => ({}) },
  "warranty-claim": { module: "/src/pages/warranty-claims/[orderId]/[claimId].astro", path: () => `/warranty-claims/${GALLERY_CLAIM.orderId}/${GALLERY_CLAIM.claimId}`, params: () => ({ ...GALLERY_CLAIM }) },
};

/** What a signed-in buyer's request carries (a guest's claim thread: the order's receipt proof). */
const accountHeaders = (page: GalleryPage): Record<string, string> => page === "warranty-claim"
  ? { cookie: `${getOrderReceiptCookieName(GALLERY_CLAIM.orderId)}=chk_gallery_receipt_proof` }
  : { cookie: GALLERY_ACCOUNT_SESSION };

/** The theme editor's sample pages answer only under a live preview: the fixture API resolves this one to the entry's theme. */
const GALLERY_PREVIEW_COOKIE = `stp_theme_preview=tpv_${"g".repeat(48)}.9999999999.${"0".repeat(64)}`;

export interface GalleryRenderPlan {
  entry: GalleryEntry;
  page: string;
  url: string;
  headers: Record<string, string>;
  /** A form posted to the page (url-encoded), or null: a GET. */
  body: string | null;
  params: Record<string, string>;
  runtime: Record<string, unknown>;
}

/** How the server renders one entry: the real page module, its URL and request runtime. */
export function galleryRenderPlan(id: string, origin: string): GalleryRenderPlan | null {
  const entry = galleryEntry(id);
  if (!entry) return null;
  setFixtureOrigin(origin);
  const page = PAGES[entry.page];
  const presence = entry.scenario.locale === "ar" ? "ar-ae" : null;
  const path = page.path(entry);
  return {
    entry,
    page: page.module,
    url: `${origin}${presence ? `/${presence}${path === "/" ? "" : path}` : path}`,
    headers: entry.page.startsWith("sample-") ? { cookie: GALLERY_PREVIEW_COOKIE } : (GALLERY_ACCOUNT_PAGES as readonly string[]).includes(entry.page) ? accountHeaders(entry.page) : {},
    body: page.form?.() ?? null,
    params: page.params(entry),
    runtime: {
      PUBLIC_API_URL: `${galleryApiBase(origin, entry.id)}/api/v1`,
      PUBLIC_API_BASE_URL: galleryApiBase(origin, entry.id),
      STOREFRONT_URL: origin,
      CDN_DOMAIN_URL: new URL(origin).host,
      STORE_TIME_ZONE: "Asia/Dhaka",
      inflightReads: new Map(),
      ...(presence ? { MARKET_PRESENCE: presence } : {}),
    },
  };
}

export interface GalleryIndexEntry {
  id: string;
  family: string;
  title: string;
  page: GalleryPage;
  locale: string;
  dir: "ltr" | "rtl";
  path: string;
  focus: GalleryEntry["focus"];
  interact: NonNullable<GalleryEntry["interact"]>;
  /** Widths the audit adds for this entry (see GalleryEntry.widths). */
  widths: number[];
  /** `localStorage` the audit seeds before the page loads (a saved cart). */
  storage: Record<string, string>;
  /** The browser cart (`cart:v3`) the harness writes before the page loads; null: an empty cart. */
  cartSeed: ReturnType<typeof galleryCartSeed> | null;
  /** Variants the resolver replaced for the fixture store (should be none). */
  fallbacks: string[];
  /** Reads the fixture API could not answer when the entry last rendered. */
  unanswered: string[];
}

/** `origin` is the server's own: the cart seed's image URLs must point at it, not at the default port. */
export function galleryIndex(origin?: string): GalleryIndexEntry[] {
  if (origin) setFixtureOrigin(origin);
  return galleryEntries().map((entry) => {
    const resolved = resolveStorefrontTheme(entryTheme(entry), galleryStoreShape(entry));
    return {
      id: entry.id,
      family: entry.family,
      title: entry.title,
      page: entry.page,
      locale: entry.scenario.locale === "ar" ? "ar" : entry.scenario.locale === "bn" ? "bn" : "en",
      dir: entry.scenario.locale === "ar" ? "rtl" : "ltr",
      path: `/__gallery/e/${entry.id}`,
      focus: entry.focus,
      interact: entry.interact ?? [],
      widths: entry.widths ?? [],
      storage: entry.scenario.storage ?? {},
      cartSeed: entry.scenario.cart ? galleryCartSeed(entry.scenario.cart) : null,
      fallbacks: resolved.fallbacks.map((fallback) => `${fallback.kind} ${fallback.key}: ${fallback.requested} -> ${fallback.resolved ?? "left out"}`),
      unanswered: [...(unansweredReads.get(entry.id) ?? [])],
    };
  });
}
