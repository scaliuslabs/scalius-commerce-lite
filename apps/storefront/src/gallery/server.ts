/**
 * What the gallery server (scripts/gallery-server.mjs) asks of the gallery:
 * the entries, how to render one (which real page, at which URL, with which
 * request runtime), the fixture API and the fixture images.
 *
 * Dev and test only. Nothing in the production build imports this folder,
 * and a production build refuses to evaluate it.
 */
import { shopCategory } from "./shops";
import { resolveStorefrontTheme } from "@scalius/shared/storefront-theme";
import { answerFixtureApi, entryTheme, galleryApiBase, galleryStoreShape, GALLERY_API_PREFIX, unansweredReads } from "./api";
import { galleryEntries, galleryEntry, GALLERY_ACCOUNT_PAGES, type GalleryEntry, type GalleryPage } from "./entries";
import { GALLERY_ACCOUNT_SESSION, GALLERY_CLAIM, GALLERY_PAID_ORDER_ID, GALLERY_THREAD_ID } from "./account";
import { GALLERY_PAYING_ORDER_ID, payingSession, PAYING_STRIPE_STUB } from "./paying";
import { GALLERY_ARTICLE_SLUG, galleryComparePath, galleryGiftCardForm, GALLERY_PAY_ORDER_ID } from "./pages";
import { getOrderReceiptCookieName } from "../lib/order-receipt-cookie";
import { serializeJsonForInlineScript } from "../lib/safe-json";
import { galleryCartSeed } from "./cart-seed";
import { installGalleryListingApp } from "./listing-app-extension";
import { installGalleryChromeApps } from "./chrome-app-extension";
import { installGalleryFloatApps } from "./float-app-extension";

// The gallery's own listing app answers as a bundled app (listing-app.tsx), its theme app for buyer pages (chrome-app.ts) and three that float (float-app.ts).
installGalleryListingApp();
installGalleryChromeApps();
installGalleryFloatApps();
import { PRODUCT_SCENARIO_SLUGS, mediaShape, setFixtureOrigin } from "./fixtures";
import { TINY_VIDEO } from "./goods";
import { pictureFrames } from "./pictures";

if (import.meta.env.PROD) {
  throw new Error("The storefront gallery is dev and test only.");
}

export { answerFixtureApi, galleryEntry, GALLERY_API_PREFIX };

/** What the store says of the pictures of an entry in a window (pictures.ts). */
export function galleryFrames(id: string, width: number, height: number) {
  const entry = galleryEntry(id);
  return entry ? pictureFrames(entry, { width, height }) : [];
}

/** The category a sample page shows: a whole shop's second one, else the fixtures'. */
const categorySlug = (entry: GalleryEntry) => (entry.scenario.shop ? shopCategory(entry.scenario.shop, false, 1).slug : "women");
const productSlug = ({ scenario }: GalleryEntry) => scenario.handle ?? (scenario.good === undefined ? PRODUCT_SCENARIO_SLUGS[scenario.product ?? "fashion"] : `good-${scenario.good}`);
const SAMPLE_PAGE = "/src/pages/theme-preview/sample/[page].astro";

/** Each gallery page: its module, URL and route params, and (`form`) a form the request posts there. */
const PAGES: Record<GalleryPage, { module: string; path: (entry: GalleryEntry) => string; params: (entry: GalleryEntry) => Record<string, string>; form?: (entry: GalleryEntry) => string | null }> = {
  home: { module: "/src/pages/index.astro", path: () => "/", params: () => ({}) },
  landing: { module: "/src/pages/pages/[slug].astro", path: () => "/pages/eid-sale", params: () => ({ slug: "eid-sale" }) },
  product: {
    module: "/src/pages/products/[slug].astro",
    path: (entry) => `/products/${productSlug(entry)}`,
    params: (entry) => ({ slug: productSlug(entry) }),
  },
  category: { module: "/src/pages/categories/[slug].astro", path: (entry) => `/categories/${categorySlug(entry)}`, params: (entry) => ({ slug: categorySlug(entry) }) },
  collection: { module: "/src/pages/collections/[id].astro", path: () => "/collections/col-eid", params: () => ({ id: "col-eid" }) },
  brand: { module: "/src/pages/brands/[slug].astro", path: () => "/brands/samsung", params: () => ({ slug: "samsung" }) },
  search: {
    module: "/src/pages/search/index.astro",
    path: (entry) => `/search?q=${entry.scenario.listing === "empty" ? "zzz-nothing" : entry.scenario.shop ? "tea" : "saree"}`,
    params: () => ({}),
  },
  categories: { module: "/src/pages/categories/index.astro", path: () => "/categories", params: () => ({}) },
  "not-found": { module: "/src/pages/404.astro", path: () => "/products/an-old-lamp", params: () => ({}) },
  cart: { module: "/src/pages/cart.astro", path: () => "/cart", params: () => ({}) },
  page: { module: "/src/pages/[slug].astro", path: () => "/returns", params: () => ({ slug: "returns" }) },
  compare: { module: "/src/pages/compare.astro", path: (entry) => galleryComparePath(entry.scenario), params: () => ({}) },
  journal: { module: "/src/pages/blog/index.astro", path: () => "/blog", params: () => ({}) },
  article: { module: "/src/pages/blog/[slug].astro", path: () => `/blog/${GALLERY_ARTICLE_SLUG}`, params: () => ({ slug: GALLERY_ARTICLE_SLUG }) },
  "gift-card": { module: "/src/pages/gift-card-balance.astro", path: () => "/gift-card-balance", params: () => ({}), form: (entry) => galleryGiftCardForm(entry.scenario) },
  pay: { module: "/src/pages/pay/index.astro", path: () => `/pay?orderId=${GALLERY_PAY_ORDER_ID}`, params: () => ({}) },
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
  "paying-checkout": { module: "/src/pages/checkout.astro", path: () => "/checkout", params: () => ({}) },
  "paying-pay": { module: "/src/pages/pay/index.astro", path: () => `/pay?orderId=${GALLERY_PAYING_ORDER_ID}`, params: () => ({}) },
  "paying-receipt": { module: "/src/pages/order-success.astro", path: () => `/order-success?orderId=${GALLERY_PAYING_ORDER_ID}&result=success`, params: () => ({}) },
  "paying-account-order": { module: "/src/pages/account/orders/[id].astro", path: () => `/account/orders/${GALLERY_PAYING_ORDER_ID}`, params: () => ({ id: GALLERY_PAYING_ORDER_ID }) },
  "warranty-claim": { module: "/src/pages/warranty-claims/[orderId]/[claimId].astro", path: () => `/warranty-claims/${GALLERY_CLAIM.orderId}/${GALLERY_CLAIM.claimId}`, params: () => ({ ...GALLERY_CLAIM }) },
};

/** What a buyer's own page asks for: the order's receipt proof (a guest's claim thread, an order being paid) or the account's session. */
const accountHeaders = (page: GalleryPage): Record<string, string> => page === "paying-pay" || page === "paying-receipt"
  ? { cookie: `${getOrderReceiptCookieName(GALLERY_PAYING_ORDER_ID)}=chk_gallery_receipt_proof` }
  : page === "warranty-claim"
  ? { cookie: `${getOrderReceiptCookieName(GALLERY_CLAIM.orderId)}=chk_gallery_receipt_proof` }
  : page === "pay" ? { cookie: `${getOrderReceiptCookieName(GALLERY_PAY_ORDER_ID)}=chk_gallery_receipt_proof` }
  : { cookie: GALLERY_ACCOUNT_SESSION };

/** The theme editor's sample pages answer only under a live preview: the fixture API resolves this one to the entry's theme. */
export const GALLERY_PREVIEW_COOKIE = `stp_theme_preview=tpv_${"g".repeat(48)}.9999999999.${"0".repeat(64)}`;

export interface GalleryRenderPlan {
  entry: GalleryEntry;
  page: string;
  url: string;
  headers: Record<string, string>;
  /** A form posted to the page (url-encoded), or null: a GET. */
  body: string | null;
  params: Record<string, string>;
  runtime: Record<string, unknown>;
  /** What stands before the page's own scripts: the tab's hand-off to the payment step, and a card form that opens no other host. */
  before: string;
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
    headers: entry.page.startsWith("sample-") ? { cookie: GALLERY_PREVIEW_COOKIE } : (entry.page === "pay" || entry.page.startsWith("paying-") || (GALLERY_ACCOUNT_PAGES as readonly string[]).includes(entry.page)) ? accountHeaders(entry.page) : {},
    body: page.form?.(entry) ?? null,
    params: page.params(entry),
    before: entry.scenario.paying
      ? `<script>${PAYING_STRIPE_STUB}for(const [key,value] of Object.entries(${serializeJsonForInlineScript(payingSession(entry))}))sessionStorage.setItem(key,value)</script>`
      : "",
    runtime: {
      PUBLIC_API_URL: `${galleryApiBase(origin, entry.id)}/api/v1`,
      PUBLIC_API_BASE_URL: galleryApiBase(origin, entry.id),
      STOREFRONT_URL: origin,
      CDN_DOMAIN_URL: new URL(origin).host,
      STORE_TIME_ZONE: "Asia/Dhaka",
      // The payment page reads its order with the store's own token (the fixture API takes any).
      ...(entry.page === "pay" || entry.page === "paying-pay" ? { API_TOKEN: "gallery" } : {}),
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

/** The browser storage an entry starts with: what the buyer viewed, and the cart. */
export function galleryStorage(id: string, origin: string): Record<string, string> {
  setFixtureOrigin(origin);
  const scenario = galleryEntry(id)?.scenario;
  return { ...scenario?.storage, ...(scenario?.cart ? { "cart:v3": JSON.stringify(galleryCartSeed(scenario.cart)) } : {}) };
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

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The index page: every entry by family, linking its render. */
export function galleryIndexHtml(): string {
  const entries = galleryIndex();
  const families = new Map<string, GalleryIndexEntry[]>();
  for (const entry of entries) families.set(entry.family, [...(families.get(entry.family) ?? []), entry]);
  const sections = [...families].map(([family, items]) => `<section><h2>${escapeHtml(family)} <small>${items.length}</small></h2><ul>${items
    .map((item) => `<li><a href="${escapeHtml(item.path)}">${escapeHtml(item.title)}</a>${item.fallbacks.length ? ` <em>falls back: ${escapeHtml(item.fallbacks.join("; "))}</em>` : ""}</li>`)
    .join("")}</ul></section>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Storefront gallery</title><style>
body{margin:0;padding:24px 16px;font:15px/1.5 system-ui,sans-serif;color:#1d1c1a;background:#fff}h1{margin:0 0 4px}p{margin:0 0 24px;color:#555}
main{max-width:1200px;margin:0 auto;columns:3 320px;column-gap:32px}section{break-inside:avoid;margin:0 0 24px}h2{font-size:16px;margin:0 0 8px}small{color:#666;font-weight:400}
ul{margin:0;padding:0 0 0 18px}a{color:#1d4ed8}em{color:#a14d00;font-size:13px}@media (prefers-color-scheme:dark){body{background:#111;color:#eee}p,small{color:#aaa}a{color:#93b4ff}em{color:#f3b36b}}
</style></head><body><header style="max-width:1200px;margin:0 auto"><h1>Storefront gallery</h1><p>${entries.length} entries: real pages, fixture data (docs/STOREFRONT-QUALITY.md).</p></header><main>${sections}</main></body></html>`;
}

function hue(text: string): number {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return hash;
}

/** Grounds a photo can hide on: a cut-out on no ground, white on white, dark on dark. */
const GROUNDS: Record<string, (h: number) => string> = {
  clear: (h) => `<path d="M420 260h360l120 160-110 90v430H410V510l-110-90z" fill="hsl(${h} 45% 45%)"/>`,
  white: () => `<rect width="100%" height="100%" fill="#fff"/><path d="M560 350h480l160 210-150 120v570H550V680L400 560z" fill="#f7f7f5" stroke="#ececea" stroke-width="6"/>`,
  dark: (h) => `<rect width="100%" height="100%" fill="#0e0e10"/><path d="M560 350h480l160 210-150 120v570H550V680L400 560z" fill="hsl(${h} 12% 14%)"/>`,
};

/** A ready-made banner: a frame along its edge and words in every corner, so that the least cut shows. */
function drawnBanner(width: number, height: number): string {
  const px = Math.min(width, height);
  const corner = (x: string, y: string, end: boolean, words: string) => `<text x="${x}" y="${y}" text-anchor="${end ? "end" : "start"}" font-size="${px * 0.07}">${words}</text>`;
  return `<rect width="100%" height="100%" fill="#0b3b2e"/><circle cx="${width * 0.82}" cy="${height * 0.5}" r="${px * 0.36}" fill="#e2b553"/><rect x="${px * 0.008}" y="${px * 0.008}" width="${width - px * 0.016}" height="${height - px * 0.016}" fill="none" stroke="#ff4d3d" stroke-width="${px * 0.016}"/>`
    + `<g font-family="system-ui,sans-serif" font-weight="800" fill="#fdf6df">${corner(`${px * 0.03}`, `${px * 0.09}`, false, "EID SALE")}${corner(`${width - px * 0.03}`, `${px * 0.09}`, true, "50% OFF")}${corner(`${px * 0.03}`, `${height - px * 0.04}`, false, "01700-000000")}${corner(`${width - px * 0.03}`, `${height - px * 0.04}`, true, "SHOP NOW")}`
    + `<text x="${width * 0.06}" y="${height * 0.5}" font-size="${px * 0.17}">Eid Mega</text><text x="${width * 0.06}" y="${height * 0.5 + px * 0.18}" font-size="${px * 0.17}">Offer</text></g>`;
}
const DRAWN: Record<string, (width: number, height: number) => string> = {
  drawnwide: drawnBanner, drawnsquare: drawnBanner, drawnphone: drawnBanner, drawntiny: drawnBanner,
  portrait: (width, height) => `<rect width="100%" height="100%" fill="#b9c7cf"/><circle cx="${width * 0.5}" cy="${height * 0.16}" r="${width * 0.15}" fill="#6b4632"/><path d="M${width * 0.2} ${height}V${height * 0.42}q${width * 0.3}-${height * 0.14} ${width * 0.6} 0V${height}z" fill="#8c2f39"/>`,
};

/** A fixture image: `<id>.jpg/<w>.webp` (a rendition) or `<id>.jpg`, drawn as an SVG of the id's shape; or the one fixture video. */
export function galleryMedia(path: string): { contentType: string; body: string | Buffer } | null {
  if (path.endsWith(".webm")) return { contentType: "video/webm", body: Buffer.from(TINY_VIDEO, "base64") };
  const match = /^([a-z0-9-]+)\.jpg(?:\/\d+\.webp)?$/.exec(path);
  if (!match) return null;
  const id = match[1]!;
  const { width, height } = mediaShape(id);
  const h = hue(id);
  const label = id.replace(/^[a-z]+-/, "").replace(/-/g, " ");
  const logo = id.startsWith("logo-");
  const kind = id.split("-")[0]!;
  const ground = DRAWN[kind]?.(width, height) ?? GROUNDS[kind]?.(h);
  const body = ground
    ? `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${ground}</svg>`
    : logo
    ? `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="hsl(${h} 30% 96%)"/><text x="50%" y="56%" text-anchor="middle" font-family="Georgia,serif" font-size="${height * 0.34}" font-weight="700" fill="hsl(${h} 45% 25%)">${escapeHtml(label)}</text></svg>`
    : `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${h} 38% 78%)"/><stop offset="1" stop-color="hsl(${(h + 40) % 360} 42% 52%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="${width * 0.7}" cy="${height * 0.35}" r="${Math.min(width, height) * 0.22}" fill="hsl(${h} 50% 92% / .5)"/><rect x="${width * 0.12}" y="${height * 0.55}" width="${width * 0.5}" height="${height * 0.3}" rx="${width * 0.02}" fill="hsl(${(h + 180) % 360} 30% 30% / .25)"/><text x="${width * 0.06}" y="${height * 0.94}" font-family="system-ui,sans-serif" font-size="${Math.min(width, height) * 0.05}" fill="hsl(${h} 40% 18% / .7)">${escapeHtml(label)}</text></svg>`;
  return { contentType: "image/svg+xml", body };
}
