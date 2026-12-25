/** Library choices are read-only render inputs, never URLs to fetch or draft writes. */
import { presenceOfPath, stripPresencePath } from "@scalius/shared/markets";
import { parsePluginSurfaceKey } from "@scalius/shared/plugins/storefront";
import { STOREFRONT_SECTION_RENDERERS, storefrontSectionSample, type StorefrontPreviewScope, type StorefrontSection, type StorefrontSectionType } from "@scalius/shared/storefront-theme";
import { isPrivateStorefrontPathname } from "./cache-policy";
import { normalizeThemePreviewRoutePath } from "./theme-preview-route";

/** The store's own records the editor's sample names; the same ones "Add" puts in the draft. */
const SAMPLE_LISTS = ["images", "categories", "collections"] as const;
const SAMPLE_IDS = /^[A-Za-z0-9_-]{1,64}(,[A-Za-z0-9_-]{1,64}){0,11}$/;

export function readLibrarySelection(url: URL): { section: StorefrontSection; scope: StorefrontPreviewScope; path: string; presence: string | null; nonce: string } | null {
  if ([...url.searchParams.keys()].some((key) => !["section", "page", "v", "lang", ...SAMPLE_LISTS].includes(key))
    || [...new Set(url.searchParams.keys())].some((key) => url.searchParams.getAll(key).length !== 1)) return null;
  const key = url.searchParams.get("section") ?? "";
  const raw = url.searchParams.get("page") ?? "";
  const nonce = url.searchParams.get("v") ?? "";
  if (!/^[a-zA-Z0-9-]{1,64}$/.test(nonce) || !raw || raw.includes("?")
    || normalizeThemePreviewRoutePath(raw) !== raw) return null;
  const language = url.searchParams.get("lang") ?? "en";
  if (!/^[A-Za-z-]{2,16}$/.test(language)) return null;
  const records = { language, images: [] as string[], categories: [] as string[], collections: [] as string[] };
  for (const list of SAMPLE_LISTS) {
    const ids = url.searchParams.get(list);
    if (ids === null) continue;
    if (!SAMPLE_IDS.test(ids)) return null;
    records[list] = ids.split(",");
  }
  const presence = presenceOfPath(raw);
  const path = presence ? stripPresencePath(raw, presence) : raw;
  // The page's own editable part, by its exact shape: a page with none (a
  // product's reviews, the blog, search, compare, an app page) offers no library.
  const [first, second, ...rest] = path.split("/").filter(Boolean);
  let scope: StorefrontPreviewScope;
  // A buyer's private page takes no sections: the theme only arranges its parts.
  if (isPrivateStorefrontPathname(path)) return null;
  if (path === "/") scope = { kind: "home" };
  else if (rest.length > 0) return null;
  else if (first === "pages" && second) scope = { kind: "landing", slug: second };
  else if (first === "products" && second) scope = { kind: "template", template: "product", main: 0 };
  else if ((first === "categories" || first === "collections" || first === "brands") && second) scope = { kind: "template", template: "collection", main: 0 };
  else if (first && !second && /^[A-Za-z0-9_-]+$/.test(first) && !["search", "products", "categories", "collections", "blog", "compare"].includes(first)) scope = { kind: "template", template: "page", main: 0 };
  else return null;
  const section: StorefrontSection | null = key !== "app" && (STOREFRONT_SECTION_RENDERERS as readonly string[]).includes(key)
    ? storefrontSectionSample(key as StorefrontSectionType, "library-section", { language, images: records.images, categoryIds: records.categories, collectionIds: records.collections })
    : parsePluginSurfaceKey(key)
      // The preview API resolves these through resolvePluginSettingValues,
      // exactly the defaults the dashboard inserts, including media/lists.
      ? { id: "library-section", type: "app", version: 1, settings: { app: key, values: {} } }
      : null;
  return section ? { section, scope, path, presence, nonce } : null;
}

/**
 * Installed before island modules; this document is a view, not a buyer
 * journey. Constant code (the page policy names it by its hash): the
 * dashboard origin and the document's nonce ride on its element
 * (`libraryPreviewAttributes`).
 */
export const LIBRARY_PREVIEW_SCRIPT = `(() => {
    const self = document.currentScript;
    const origin = self.getAttribute('data-dashboard');
    const nonce = self.getAttribute('data-nonce');
    const stop = (event) => { event.preventDefault(); event.stopImmediatePropagation(); };
    for (const name of ['click', 'auxclick', 'submit']) window.addEventListener(name, stop, true);
    // Canonical units and app wrappers are display:contents, so inspect the
    // boxes they hold (the same boundary used by the main preview bridge).
    const drawn = (element) => {
      const style = getComputedStyle(element);
      if (style.visibility === 'hidden' || style.display === 'none') return false;
      if (style.display !== 'contents') return element.getBoundingClientRect().height > 0;
      if ([...element.children].some(drawn)) return true;
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().height > 0;
    };
    const ready = () => {
      const units = [...document.querySelectorAll('[data-home-render-unit]')];
      const visible = units.some(drawn);
      const failed = document.querySelector('[data-library-render-failed]') !== null;
      parent.postMessage({type: 'scalius:library-preview', v: nonce, state: failed ? 'failed' : visible ? 'ready' : 'empty'}, origin);
    };
    window.addEventListener('load', ready, {once: true});
  })();`;

/** The library preview script's attributes. */
export function libraryPreviewAttributes(origin: string, nonce: string): Record<string, string> {
  return { "data-dashboard": origin, "data-nonce": nonce };
}
