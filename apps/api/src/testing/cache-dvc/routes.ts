/**
 * Every cached public read the harness exercises (each route family of
 * `PUBLIC_API_CACHE_ROUTES` with representative queries for the seeded
 * store), and the storefront pages composed from them the way the storefront
 * batch composes a render.
 */
import { createHmac, hkdfSync } from "node:crypto";
import { isPublicApiCacheRoute, withMarketPresence } from "@scalius/shared/public-api-cache-routes";
import { RUNTIME_SECRET_HKDF_SALT, RUNTIME_SECRET_BYTES } from "@scalius/shared/runtime-secrets";
import { SITEMAP_PAGE_SIZE } from "@scalius/shared/sitemap-pagination";
import { DVC_IDS, DVC_SEARCH_WORDS } from "./seed-store";

/** The harness Worker's master secret (a test value): signed continuations need one. */
export const DVC_MASTER_SECRET = "dvc-harness-master-secret-0123456789abcdef0123";

/**
 * A product sitemap page boundary signed as the API signs it
 * (`apps/api/src/utils/public-cursor.ts`), for a page after the first. The
 * position is past every seeded product, so the page lists them all and its
 * proof covers the keyset read.
 */
function signedSitemapAfter(page: number, limit: number): string {
  const secret = Buffer.from(hkdfSync("sha256", DVC_MASTER_SECRET, RUNTIME_SECRET_HKDF_SALT, "public-discovery-cursor", RUNTIME_SECRET_BYTES)).toString("base64url");
  const position = `${(4_102_444_800).toString(36)}.${Buffer.from("p_zzzz").toString("base64url")}`;
  const signature = createHmac("sha256", secret).update(`sitemap-products:${page}:${limit}\n${position}`).digest("base64url");
  return `${position}.${signature}`;
}

const LIST = "page=1&limit=20";

function productParts(): string[] {
  const parts = [
    `/api/v1/products?${LIST}&sort=newest`,
    // No order named, as the storefront sends a bare listing: the store's default (the catalogue settings row).
    `/api/v1/products?${LIST}`,
    `/api/v1/products?${LIST}&material=linen`,
    // A chosen colour: its cards carry that colour's SKU and photo.
    `/api/v1/products?${LIST}&option.colour=gold`,
    `/api/v1/products?${LIST}&sort=price-asc`,
    `/api/v1/products?${LIST}&sort=price-desc`,
    `/api/v1/products?${LIST}&sort=name-asc`,
    `/api/v1/products?${LIST}&sort=discount`,
    // Best selling: the popular walk and the newest rest, whole and narrowed by a facet value.
    `/api/v1/products?${LIST}&sort=popular`,
    `/api/v1/products?${LIST}&sort=popular&material=linen`,
    `/api/v1/products?${LIST}&search=panjabi`,
    `/api/v1/products?${LIST}&search=silk&sort=relevance`,
    `/api/v1/products?${LIST}&category=panjabi&sort=newest`,
    `/api/v1/products?${LIST}&hasDiscount=true`,
    `/api/v1/products?${LIST}&minPrice=1000&maxPrice=3000`,
    `/api/v1/products?ids=p_linen,p_silk,p_bag`,
    "/api/v1/products/search?search=linen",
    // Predictive search: products, categories and pages; a category filter and a price range.
    "/api/v1/search?q=panjabi",
    "/api/v1/search?q=about&limit=5",
    "/api/v1/search?q=panjabi&categoryId=cat_panjabi&minPrice=1000&maxPrice=3000&searchPages=false",
    // Words found only in a product's, category's or page's rich text (seed-store.ts
    // DVC_SEARCH_WORDS): in plain text, and inside markup only, which matches through the raw text
    // until the search-text backfill fills the row, then never. Only `srch` and `pg:*` follow them.
    ...DVC_SEARCH_WORDS.map((word) => `/api/v1/search?q=${word}`),
    // The one listing whose answer moves when only `srch` does (a missing `deps.search()` shows here).
    `/api/v1/products?${LIST}&search=velquar`,
    "/api/v1/products/feed",
    // Each catalogue channel's feed (MARKETS-DESIGN D6): its publications and locations.
    "/api/v1/products/feed?channel=sc_meta",
    "/api/v1/products/feed?channel=sc_agents&ids=p_linen,p_bag,p_shoe",
    // A feed file's first page: it finds where the file ends from every product row's creation time.
    "/api/v1/products/feed?from=0&limit=100",
    "/api/v1/products/sitemap",
    // The sitemap index's outline (the only count), and a later page at its signed boundary.
    `/api/v1/products/sitemap?outline=true&limit=${SITEMAP_PAGE_SIZE}`,
    `/api/v1/products/sitemap?page=2&limit=100&after=${signedSitemapAfter(2, 100)}`,
    "/api/v1/products/recommendations?limit=8",
    "/api/v1/products/recommendations?productIds=p_linen&limit=8",
    // With what the published theme's card shows: its facts and fields.
    "/api/v1/products/recommendations?productIds=p_linen&limit=8&card=theme",
    "/api/v1/products/compare?ids=p_linen,p_cotton,p_silk",
    "/api/v1/products/by-slugs?slugs=linen-panjabi,cotton-panjabi,silk-panjabi,missing-slug",
    "/api/v1/products/linen-panjabi/sections/variants",
    "/api/v1/products/silk-panjabi/sections/options",
    "/api/v1/products/linen-panjabi/sections/related_products",
    "/api/v1/products/linen-panjabi/sections/additional_info",
  ];
  for (const slug of DVC_IDS.productSlugs) parts.push(`/api/v1/products/${slug}`);
  // A "not found" is cached too: it must stay right while products change around it.
  parts.push("/api/v1/products/no-such-product");
  return parts;
}

function categoryParts(): string[] {
  const parts = [
    "/api/v1/categories",
    "/api/v1/categories/summaries",
    "/api/v1/categories/tree",
  ];
  for (const slug of DVC_IDS.categorySlugs) {
    parts.push(
      `/api/v1/categories/${slug}`,
      `/api/v1/categories/${slug}/products?${LIST}&sort=newest`,
    );
  }
  parts.push(
    // No order named: the store's default, read in the category lookup's batch.
    `/api/v1/categories/men/products?${LIST}`,
    `/api/v1/categories/panjabi/products?${LIST}&material=linen`,
    `/api/v1/categories/men/products?${LIST}&sort=price-asc`,
    `/api/v1/categories/men/products?${LIST}&sort=popular`,
    `/api/v1/categories/panjabi/products?${LIST}&sort=price-desc&material=linen`,
    "/api/v1/categories/men/children",
    "/api/v1/categories/no-such-category",
    "/api/v1/categories/festive-panjabi/breadcrumb",
    "/api/v1/categories/panjabi/sections/summary",
    "/api/v1/categories/panjabi/sections/text?field=description",
    `/api/v1/categories/panjabi/product-summaries?${LIST}`,
  );
  return parts;
}

function otherParts(): string[] {
  return [
    "/api/v1/brands",
    "/api/v1/brands/sitemap",
    "/api/v1/brands/aarong",
    "/api/v1/brands/yellow",
    "/api/v1/brands/no-such-brand",
    `/api/v1/brands/aarong/products?${LIST}`,
    "/api/v1/collections",
    "/api/v1/collections/directory",
    "/api/v1/collections/col_manual",
    "/api/v1/collections/col_dynamic",
    "/api/v1/collections/col_hidden",
    "/api/v1/storefront/homepage",
    "/api/v1/objects/custom.faq",
    "/api/v1/objects/custom.faq?handle=returns&limit=1",
    "/api/v1/objects/custom.size_chart",
    "/api/v1/objects/acme.loyalty.tiers",
    "/api/v1/storefront/layout",
    // The product template's part: the app component's questions of the product shown.
    "/api/v1/storefront/template/product?resource=product:p_linen",
    "/api/v1/storefront/template/product?resource=product:p_cotton",
    // Named layouts with sections of their own, one that is ready-made, and one the theme never had.
    "/api/v1/storefront/template/product?resource=product:p_linen&layout=wide",
    "/api/v1/storefront/template/product?resource=product:p_linen&layout=quick",
    "/api/v1/storefront/template/collection?layout=shelf",
    "/api/v1/storefront/template/collection?layout=gone",
    ...DVC_IDS.landingSlugs.map((slug) => `/api/v1/storefront/landing/${slug}`),
    "/api/v1/storefront/pages/slug/about",
    "/api/v1/checkout/config",
    // The one market-keyed read: the India market's subfolder.
    "/api/v1/checkout/config?presence=en-in",
    "/api/v1/storefront/markets",
    "/api/v1/storefront/redirect?path=/products/old-linen-panjabi",
    "/api/v1/checkout-languages/active",
    "/api/v1/shipping-methods",
    // A destination's zone: a Bangladesh place, and abroad by postal prefix, admin area and country.
    "/api/v1/shipping-methods?cityId=loc_dhaka&zoneId=loc_mirpur",
    "/api/v1/shipping-methods?countryCode=US&adminArea=CA&postalCode=94103",
    "/api/v1/shipping-methods?countryCode=US&postalCode=97201",
    "/api/v1/locations/cities",
    "/api/v1/locations/zones?cityId=loc_dhaka",
    "/api/v1/locations/areas?zoneId=loc_mirpur",
    // Address rules are code: a release, never a write, changes them.
    "/api/v1/address-rules/US",
    "/api/v1/attributes/category-slug/panjabi",
    "/api/v1/attributes/search-filters",
    "/api/v1/pages",
    "/api/v1/pages/slug/about",
    "/api/v1/pages/slug/no-such-page",
    "/api/v1/pages/page_ship",
    "/api/v1/articles",
    "/api/v1/articles/slug/eid-lookbook",
    // The pages and articles sitemaps: noIndex, exclusion, publication and schedule filtered before the limit.
    "/api/v1/pages/sitemap",
    "/api/v1/articles/sitemap",
    "/api/v1/articles/slug/no-such-article",
    "/api/v1/seo",
    "/api/v1/navigation",
    "/api/v1/navigation/placements",
    "/api/v1/navigation/menus/menu_main?revision=1&dependencyRevision=1",
    "/api/v1/navigation/menus/menu_main/items?revision=1&dependencyRevision=1",
    "/api/v1/navigation/menu_footer",
  ];
}

/**
 * The India presence's priced reads (MARKETS-DESIGN D5): FX-derived prices,
 * its market list (with a quantity break), its scheduled sale, and the draft
 * and segment lists no public read applies.
 */
function presenceParts(): string[] {
  const presence = "presence=en-in";
  // One part per priced code path; the page catalogue adds the presence pages.
  return [
    `/api/v1/products?${LIST}&sort=newest&${presence}`,
    `/api/v1/products?${LIST}&sort=price-asc&${presence}`,
    `/api/v1/products?${LIST}&minPrice=1000&maxPrice=3000&${presence}`,
    `/api/v1/products/search?search=linen&${presence}`,
    `/api/v1/search?q=panjabi&${presence}`,
    `/api/v1/products/feed?${presence}`,
    `/api/v1/products/recommendations?productIds=p_linen&limit=8&card=theme&${presence}`,
    `/api/v1/products/compare?ids=p_linen,p_cotton,p_silk&${presence}`,
    `/api/v1/products/by-slugs?slugs=linen-panjabi,cotton-panjabi,silk-panjabi&${presence}`,
    `/api/v1/products/linen-panjabi/sections/variants?${presence}`,
    ...["linen-panjabi", "silk-panjabi"].map((slug) => `/api/v1/products/${slug}?${presence}`),
    `/api/v1/categories/panjabi/products?${LIST}&sort=newest&${presence}`,
    `/api/v1/collections/col_dynamic?${presence}`,
    `/api/v1/storefront/homepage?${presence}`,
    `/api/v1/storefront/layout?${presence}`,
    `/api/v1/shipping-methods?${presence}`,
  ];
}

/**
 * The Bangla presence of the India market (MARKETS-DESIGN D9): every read
 * that folds a translation or resolves a localized handle, in its language.
 */
function languageParts(): string[] {
  const presence = "presence=bn-in";
  return [
    `/api/v1/products?${LIST}&sort=newest&${presence}`,
    `/api/v1/products/search?search=linen&${presence}`,
    `/api/v1/search?q=panjabi&${presence}`,
    `/api/v1/products/feed?${presence}`,
    `/api/v1/products/sitemap?${presence}`,
    // The localized handle of a product.
    `/api/v1/products/linen-panjabi-bn?${presence}`,
    `/api/v1/products/silk-panjabi?${presence}`,
    // A French handle: another language's handle still reaches the product.
    `/api/v1/products/panjabi-soie?${presence}`,
    `/api/v1/products/silk-panjabi/sections/options?${presence}`,
    `/api/v1/categories/tree?${presence}`,
    `/api/v1/categories/panjabi-bn?${presence}`,
    `/api/v1/categories/panjabi-bn/products?${LIST}&sort=newest&${presence}`,
    `/api/v1/brands/aarong-bn?${presence}`,
    `/api/v1/collections/col_manual?${presence}`,
    `/api/v1/storefront/homepage?${presence}`,
    `/api/v1/storefront/layout?${presence}`,
    `/api/v1/storefront/pages/slug/amader-kotha?${presence}`,
    `/api/v1/articles/slug/eid-lookbook?${presence}`,
    `/api/v1/navigation?${presence}`,
    `/api/v1/shipping-methods?${presence}`,
    `/api/v1/checkout/config?${presence}`,
    `/api/v1/checkout-languages/active?${presence}`,
  ];
}

/** Every part the harness caches, in a stable order. */
export function dvcPartCatalogue(): string[] {
  const parts = [...productParts(), ...categoryParts(), ...otherParts(), ...presenceParts(), ...languageParts()];
  const unique = [...new Set(parts)];
  const notCached = unique.filter((part) => !isPublicApiCacheRoute(new URL(part, "https://api.internal")));
  if (notCached.length > 0) throw new Error(`Not public cached routes: ${notCached.join(", ")}`);
  return unique;
}

export interface DvcPage {
  readonly name: string;
  readonly parts: readonly string[];
}

const SHELL = ["/api/v1/storefront/layout"];
const COMMERCE = ["/api/v1/shipping-methods", "/api/v1/checkout/config"];

/** A presence page's reads: the layout and its own, the market-keyed ones with the presence. */
function presenceShell(presence: string, ...parts: string[]): string[] {
  return [...SHELL, ...parts].map((part) => {
    const url = withMarketPresence(new URL(part, "https://api.internal"), presence);
    return `${url.pathname}${url.search}`;
  });
}

/** Storefront pages as the batch composes them (layout plus the page's reads). */
export function dvcPageCatalogue(): DvcPage[] {
  const pages: DvcPage[] = [
    { name: "home", parts: [...SHELL, "/api/v1/storefront/homepage", ...COMMERCE] },
    // A presence page: every market-keyed read carries the presence.
    { name: "home:en-in", parts: presenceShell("en-in", "/api/v1/storefront/homepage", ...COMMERCE) },
    { name: "product:linen-panjabi:en-in", parts: presenceShell("en-in", "/api/v1/products/linen-panjabi", ...COMMERCE) },
    { name: "shop-all-price:en-in", parts: presenceShell("en-in", `/api/v1/products?${LIST}&sort=price-asc`) },
    // The Bangla presence: translated text and localized handles.
    { name: "home:bn-in", parts: presenceShell("bn-in", "/api/v1/storefront/homepage", ...COMMERCE) },
    { name: "product:linen-panjabi-bn:bn-in", parts: presenceShell("bn-in", "/api/v1/products/linen-panjabi-bn", ...COMMERCE) },
    { name: "category:panjabi-bn:bn-in", parts: presenceShell("bn-in", "/api/v1/categories/panjabi-bn", `/api/v1/categories/panjabi-bn/products?${LIST}&sort=newest`) },
    { name: "cms:amader-kotha:bn-in", parts: presenceShell("bn-in", "/api/v1/storefront/pages/slug/amader-kotha") },
    { name: "cart-shell:bn-in", parts: presenceShell("bn-in", ...COMMERCE, "/api/v1/checkout-languages/active", "/api/v1/locations/cities") },
    { name: "feed:en-in", parts: [`/api/v1/products/feed?presence=en-in`, "/api/v1/seo"] },
    { name: "search", parts: [...SHELL, `/api/v1/products?${LIST}&search=panjabi`] },
    { name: "shop-all-price", parts: [...SHELL, `/api/v1/products?${LIST}&sort=price-asc`] },
    { name: "collection", parts: [...SHELL, "/api/v1/collections/col_manual"] },
    { name: "collection-dynamic", parts: [...SHELL, "/api/v1/collections/col_dynamic"] },
    { name: "brand", parts: [...SHELL, "/api/v1/brands/aarong", `/api/v1/brands/aarong/products?${LIST}`] },
    { name: "cms", parts: [...SHELL, "/api/v1/storefront/pages/slug/about"] },
    { name: "landing", parts: [...SHELL, "/api/v1/storefront/landing/eid", ...COMMERCE] },
    { name: "article", parts: [...SHELL, "/api/v1/articles/slug/eid-lookbook"] },
    { name: "cart-shell", parts: [...SHELL, ...COMMERCE, "/api/v1/checkout-languages/active", "/api/v1/locations/cities"] },
    { name: "sitemap-products", parts: ["/api/v1/products/sitemap"] },
    { name: "sitemap-index-products", parts: [`/api/v1/products/sitemap?outline=true&limit=${SITEMAP_PAGE_SIZE}`] },
    { name: "feed", parts: ["/api/v1/products/feed", "/api/v1/seo"] },
    { name: "feed:meta", parts: ["/api/v1/products/feed?channel=sc_meta", "/api/v1/seo"] },
  ];
  for (const slug of DVC_IDS.productSlugs.slice(0, 8)) {
    pages.push({ name: `product:${slug}`, parts: [...SHELL, `/api/v1/products/${slug}`, ...COMMERCE] });
  }
  for (const slug of ["men", "panjabi", "festive-panjabi", "saree"]) {
    pages.push({ name: `category:${slug}`, parts: [...SHELL, `/api/v1/categories/${slug}`, `/api/v1/categories/${slug}/products?${LIST}&sort=newest`] });
  }
  return pages;
}
