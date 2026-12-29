/**
 * The theme a request renders with: the published theme, or the merchant's
 * draft while a dashboard theme preview cookie is active, resolved against
 * the store's shape with the same resolver the dashboard uses, with its
 * brand images (logo, footer logo, favicon). Resolved once per request and
 * shared through `locals`, so pages (homepage sections, product layout), the
 * Layout and every product card agree without extra reads.
 */
import {
  DEFAULT_STOREFRONT_THEME,
  EMPTY_STORE_SHAPE,
  EMPTY_STOREFRONT_BRAND_ASSETS,
  STOREFRONT_SKIN_IMAGES_MAX,
  storefrontThemeSkinMediaCandidates,
  resolveStorefrontTheme,
  STOREFRONT_GRIDS,
  storefrontPhotoFrameOf,
  resolveDocumentBindings,
  hasSettingBindings,
  readSentStoreShape,
  resolveStorefrontLayout,
  storefrontThemeDrawing,
  STOREFRONT_DEFAULT_LAYOUT,
  STOREFRONT_LAYOUT_PREVIEW_QUERY,
  storefrontThemeDocumentSchema,
  storefrontThemeWithoutSamples,
  repairSentStorefrontThemeDocument,
  type ResolvedStorefrontTheme,
  type ResolvedStorefrontThemeLayout,
  type StoreShape,
  type StorefrontBrandAsset,
  type StorefrontBrandAssets,
  type StorefrontThemeBrand,
  type StorefrontThemeDocument,
  type SettingBindingContext,
  type StorefrontLayoutFacts,
  type StorefrontLayoutKind,
  type StorefrontPageTemplate,
} from "@scalius/shared/storefront-theme";
import {
  getThemePreviewHomepageSections,
  resolveThemePreview,
  type CategoryNavigationNode,
  type HomepageSectionData,
  type ThemePreviewData,
  type ThemePreviewResolution,
  type ThemePreviewSectionsRead,
} from "./api/storefront";
import { getRuntimePresence } from "./api/runtime";
import { resolveStoreDisplayName } from "./store-identity";
import { getAbsoluteStorefrontSeoBaseUrl } from "./seo-base-url";
import { readThemePreviewCookie } from "./theme-preview-cookie";
import { isBuyerOwnPagePath } from "./theme-preview-route";
import { storefrontLanguage, type StorefrontLanguage } from "./storefront-language";
import { readStorefrontExtensions, type StorefrontRenderJob } from "@scalius/shared/plugins/storefront-components";

export interface RequestTheme {
  theme: StorefrontThemeDocument;
  /** The document resolved against the store's shape (fit fallbacks applied). */
  resolved: ResolvedStorefrontTheme;
  /** What today's components render (`resolved.layout`: card, grid, gallery...). */
  layout: ResolvedStorefrontThemeLayout;
  /** The document's brand images (logo, footer logo, favicon); null where it names none. */
  brand: StorefrontBrandAssets;
  /** Images the document's unit skins name, by media id (`readSkinMedia`). */
  skinMedia: ReadonlyMap<string, StorefrontBrandAsset>;
  /** The cookie's token, when the request carries one (valid or not). */
  previewToken: string | null;
  preview: ThemePreviewData | null;
  /**
   * The API answered that the cookie's session is over (expired, revoked or
   * unknown): the only case that drops the cookie. False with no cookie, a
   * live preview, or no answer (the cookie is kept for the next request).
   */
  previewEnded: boolean;
  /** The store's language for the storefront's own words (lib/storefront-copy.ts). */
  language: StorefrontLanguage;
  /** The store can send SMS (the layout's `messaging`). */
  sendsSms: boolean;
  bindingContext: SettingBindingContext;
  shape: StoreShape;
  /** What the sections and footer a merchant left empty fill themselves from. */
  automatic: AutomaticContent;
  /** The page renders the default in place of an unreadable document: never shared-cached. */
  degraded: boolean;
  /**
   * Active apps' surfaces (`<plugin id>/<type>`) whose object reads need the
   * page's resource: component sections whose reads bind it, and components
   * that declare reads (the product template's part answers both).
   */
  objectReaders: { sections: ReadonlySet<string>; components: ReadonlySet<string> };
  /** The named layout the page is drawn in (layouts.ts); null: its kind's default. `theme` is already as that layout's pages see it. */
  layoutId: string | null;
  /** The product page's app components' object records, by block id (the product template's part). */
  componentObjects?: ReadonlyMap<string, ComponentObjects>;
}

/** A page that can have a layout of its own: its kind, every choice made for it (the most specific first) and what is known of it. */
export interface PageLayoutChoice {
  kind: StorefrontLayoutKind;
  named: ReadonlyArray<string | null | undefined> | ((theme: StorefrontThemeDocument) => ReadonlyArray<string | null | undefined>);
  facts?: StorefrontLayoutFacts;
}

/**
 * The document as this page's layout sees it, and that layout's id: the one
 * decision of the whole platform (`resolveStorefrontLayout`). The other
 * layouts stay behind: nothing below reads them.
 */
function themeOfPage(theme: StorefrontThemeDocument, page: PageLayoutChoice | undefined, asked: string | null): { theme: StorefrontThemeDocument; layoutId: string | null } {
  const { layouts, removedLayouts, ...others } = theme;
  const rest = layouts || removedLayouts ? others : theme;
  if (!page) return { theme: rest, layoutId: null };
  const named = typeof page.named === "function" ? page.named(theme) : page.named;
  const { id, layout } = resolveStorefrontLayout(theme, page.kind, { named: asked ? [asked, ...named] : named, ...(page.facts && !asked ? { facts: page.facts } : {}) });
  return { theme: id === null ? rest : storefrontThemeDrawing(rest, layout), layoutId: id };
}

/** The store's own name and main categories (the layout's), for a section left empty. */
export interface AutomaticContent {
  storeName: string | null;
  categories: ReadonlyArray<{ id: string; name: string; slug: string; description: null; imageUrl: string | null; canonicalPath: string | null }>;
}
const NO_AUTOMATIC_CONTENT: AutomaticContent = { storeName: null, categories: [] };

export function automaticContent(layoutData: { business?: unknown; categoryTree?: unknown } | null | undefined): AutomaticContent {
  const business = layoutData?.business as Parameters<typeof resolveStoreDisplayName>[0];
  const nodes = (layoutData?.categoryTree as { nodes?: CategoryNavigationNode[] } | null | undefined)?.nodes ?? [];
  return {
    storeName: resolveStoreDisplayName(business, getAbsoluteStorefrontSeoBaseUrl()),
    categories: nodes.filter((node) => node.parentId === null && node.slug)
      .map(({ id, name, slug, imageUrl, canonicalPath }) => ({ id, name, slug, description: null, imageUrl, canonicalPath })),
  };
}

type ComponentObjects = NonNullable<Extract<StorefrontRenderJob, { kind: "section" }>["objects"]>;

/** The surfaces of the layout's `appExtensions` whose object reads need the page's resource. */
function objectReadersOf(appExtensions: unknown): RequestTheme["objectReaders"] {
  const sections = new Set<string>();
  const components = new Set<string>();
  for (const extension of readStorefrontExtensions(appExtensions)) {
    for (const type of extension.resourceSections ?? []) sections.add(`${extension.pluginId}/${type}`);
    for (const component of extension.components) if (component.reads) components.add(`${extension.pluginId}/${component.type}`);
  }
  return { sections, components };
}

interface ThemeLocals {
  storefrontTheme?: Promise<RequestTheme>;
  themePreview?: RequestPreview | null;
}

interface RequestPreview {
  token: string;
  resolution: Promise<ThemePreviewResolution>;
  /** The read of the draft's sections this page starts with, by its key. */
  sections?: { key: string; data: Promise<HomepageSectionData | null> };
  /** A document nobody saved, drawn in the draft's place (`previewDocument`). */
  document?: StorefrontThemeDocument;
}

/** The sections a page's draft shows, as far as its address tells: the homepage's, a landing page's or a layout's (the one it names, else the default). */
function previewSectionsAt({ pathname, searchParams }: URL): ThemePreviewSectionsRead | null {
  const [root = "", handle, ...rest] = pathname.replace(/^\/|\/$/g, "").split("/");
  if (rest.length > 0) return null;
  if (!handle && root === "") return {};
  if (handle && root === "pages") return { pageSlug: handle };
  const template = handle ? PAGE_TEMPLATES[root] : root === "search" || root === "cart" || root === "compare" ? undefined : "page";
  const layout = searchParams.get(STOREFRONT_LAYOUT_PREVIEW_QUERY);
  return template ? { template, layout: layout === STOREFRONT_DEFAULT_LAYOUT ? null : layout } : null;
}
const PAGE_TEMPLATES: Readonly<Record<string, StorefrontPageTemplate | undefined>> = { products: "product", collections: "collection", categories: "collection", brands: "collection", blog: "post" };

/**
 * The preview the request's cookie asks for, or null: its draft is read once
 * per request, and a page's draft sections with it, so the middleware starts
 * both beside the layout read and a preview waits one trip, not three. A
 * buyer's own page never draws a draft, whatever asked for it (a frame, a
 * fetch, an object): the cookie is not even read there.
 */
function requestThemePreview(astro: { request: Request; locals: object }): RequestPreview | null {
  const locals = astro.locals as ThemeLocals;
  if (locals.themePreview !== undefined) return locals.themePreview;
  const { pathname } = new URL(astro.request.url);
  const token = isBuyerOwnPagePath(pathname) ? "" : readThemePreviewCookie(astro.request.headers.get("cookie"));
  return locals.themePreview = token ? { token, resolution: resolveThemePreview(token) } : null;
}

/** Starts a page's preview reads (the middleware, before the page's own reads). */
export function startThemePreview(astro: { request: Request; locals: object }): void {
  const preview = requestThemePreview(astro);
  const read = preview && astro.request.method === "GET" ? previewSectionsAt(new URL(astro.request.url)) : null;
  if (read) void previewSections(astro, read);
}

/** From here the request draws this document, which nobody saved, as its draft (`/theme-preview/look`). */
export function previewDocument(astro: { request: Request; locals: object }, preview: ThemePreviewData, document: StorefrontThemeDocument): void {
  const locals = astro.locals as ThemeLocals;
  const { token } = requestThemePreview(astro)!;
  locals.themePreview = { token, document, resolution: Promise.resolve({ state: "live", preview: { ...preview, theme: document } }) };
  delete locals.storefrontTheme;
}

/** The draft's section data for a page (null: it could not be read). Read once while the page asks for what its address told. */
export function previewSections(astro: { request: Request; locals: object }, read: ThemePreviewSectionsRead): Promise<HomepageSectionData | null> {
  const preview = requestThemePreview(astro);
  if (!preview) return Promise.resolve(null);
  const key = JSON.stringify([read.template, read.pageSlug, read.resource, read.layout ?? null]);
  // The API knows the saved draft's sections only: an unsaved document sends its own.
  const { document } = preview;
  const sections = document && !read.pageSlug ? { sections: read.template ? document.pages.templates[read.template as StorefrontPageTemplate].sections : document.pages.home } : {};
  if (preview.sections?.key !== key) preview.sections = { key, data: getThemePreviewHomepageSections(preview.token, { ...read, ...sections, presence: getRuntimePresence() }) };
  return preview.sections.data;
}

export interface StorefrontThemeRead {
  theme: StorefrontThemeDocument;
  /**
   * The API sent a document this storefront cannot read (a newer theme
   * version during an API-first deploy, or a broken document): the page
   * renders the default theme, so it must never enter the shared page cache.
   * A document read with repairs is not degraded: it is this build's drawing
   * of it (the page cache keys on the Worker's version).
   */
  degraded: boolean;
}

/** Signatures this isolate already reported (a log dedupe hint only, bounded). */
const reportedThemeReads = new Set<string>();
const REPORTED_THEME_READS_MAX = 32;

function reportThemeReadOnce(signature: string, report: () => void): void {
  if (reportedThemeReads.has(signature)) return;
  if (reportedThemeReads.size >= REPORTED_THEME_READS_MAX) reportedThemeReads.clear();
  reportedThemeReads.add(signature);
  report();
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** A schema path as the logs show it: indexes elided, each part cut short; never a value. */
function maskedPath(path: readonly PropertyKey[]): string {
  return path.map((part) => (typeof part === "number" || /^\d+$/.test(String(part)) ? "#" : String(part).slice(0, 40))).join(".") || "(root)";
}

/**
 * The theme document the storefront renders for a value from the API
 * (`readSentStorefrontThemeDocument`): a document of this build's version
 * that a newer API grew (a key, a list member this build does not know)
 * draws as itself without what this build cannot read; one of an older
 * version is upgraded. What does not read at all (a newer version, not a
 * document) renders `DEFAULT_STOREFRONT_THEME` whole and reads as degraded.
 * Either is logged once per isolate and signature, masked: the document's
 * declared version and the schema paths (indexes elided), never a value.
 */
export function readStorefrontThemeDocument(value: unknown): StorefrontThemeRead {
  if (value === undefined || value === null) return { theme: DEFAULT_STOREFRONT_THEME, degraded: false };
  // The fast path: a document this build reads as it is.
  const strict = storefrontThemeDocumentSchema.safeParse(value);
  if (strict.success) return { theme: strict.data, degraded: false };
  // A document read with repairs is read once per isolate while the API keeps sending it (keyed by its JSON).
  let key: string | null;
  try { key = JSON.stringify(value); } catch { key = null; }
  const known = key === null ? undefined : repairedThemeReads.get(key);
  if (known) return known;
  const read = readRepaired(value);
  if (key !== null && key.length <= REPAIRED_THEME_READ_KEY_MAX) {
    if (repairedThemeReads.size >= REPAIRED_THEME_READS_MAX) repairedThemeReads.delete(repairedThemeReads.keys().next().value!);
    repairedThemeReads.set(key, read);
  }
  return read;
}

/** Reads this isolate repaired, by the sent document's JSON (the published theme, a preview or two): bounded. */
const repairedThemeReads = new Map<string, StorefrontThemeRead>();
const REPAIRED_THEME_READS_MAX = 8;
const REPAIRED_THEME_READ_KEY_MAX = 1_000_000;

function readRepaired(value: unknown): StorefrontThemeRead {
  const read = repairSentStorefrontThemeDocument(value);
  const version = (value as { version?: unknown }).version;
  const declared = typeof version === "number" && Number.isSafeInteger(version) ? version : null;
  if (read.ok) {
    if (read.repairs) {
      const paths = [...new Set(read.repairs.map((repair) => maskedPath(repair.path.split("."))))].slice(0, 5);
      const reasons = [...new Set(read.repairs.map((repair) => repair.reason))];
      reportThemeReadOnce(`repaired:${declared}:${paths.join(",")}`, () => console.warn("[theme] Theme document read with repairs; drawing it without what this build cannot read.", {
        version: declared,
        expected: DEFAULT_STOREFRONT_THEME.version,
        paths,
        reasons,
      }));
    }
    // Shared by every request that gets the same document: frozen, as the default theme is.
    return { theme: deepFreeze(read.document), degraded: false };
  }
  reportThemeReadOnce(`unreadable:${declared}:${read.reason}`, () => console.warn("[theme] Unreadable theme document; rendering the default theme uncached.", {
    version: declared,
    expected: DEFAULT_STOREFRONT_THEME.version,
    paths: (storefrontThemeDocumentSchema.safeParse(value).error?.issues ?? []).slice(0, 3).map((issue) => maskedPath(issue.path)),
  }));
  return { theme: DEFAULT_STOREFRONT_THEME, degraded: true };
}

/** The theme document a value renders (see `readStorefrontThemeDocument`). */
export function readStorefrontTheme(value: unknown): StorefrontThemeDocument {
  return readStorefrontThemeDocument(value).theme;
}

/**
 * The store shape from the API, fact by fact (`readSentStoreShape`): a fact
 * a newer API added is left out, and one an older API does not send (or one
 * out of bounds) reads as an empty store's, so only the blocks whose fit
 * reads that fact fall back to their always-fitting variant. Anything that
 * is not a shape reads as an empty store. Logged once per isolate and
 * signature, by fact names only.
 */
export function readStoreShape(value: unknown): StoreShape {
  if (value === undefined || value === null) return EMPTY_STORE_SHAPE;
  const read = readSentStoreShape(value);
  if (read.shape === EMPTY_STORE_SHAPE || read.repaired.length > 0 || read.unknown > 0) {
    const facts = read.shape === EMPTY_STORE_SHAPE ? "(all)" : read.repaired.join(",");
    reportThemeReadOnce(`shape:${facts}:${read.unknown}`, () => console.warn("[theme] Store shape read with repairs; those facts read as an empty store's.", { facts, unknown: read.unknown }));
  }
  return read.shape;
}

function readBrandAsset(value: unknown, id: string | null): StorefrontBrandAsset | null {
  if (!id || !value || typeof value !== "object") return null;
  const asset = value as Record<string, unknown>;
  const url = typeof asset.url === "string" ? asset.url.trim() : "";
  if (asset.id !== id || !url) return null;
  const size = (side: unknown) => (typeof side === "number" && Number.isFinite(side) && side > 0 ? side : null);
  return {
    id,
    url,
    alt: typeof asset.alt === "string" ? asset.alt : "",
    width: size(asset.width),
    height: size(asset.height),
  };
}

/**
 * The brand images the API resolved for a document, kept only where they are
 * the images the document names (`brand.logo`, `darkLogo`, `footerLogo`, `favicon`), so
 * a theme that renders (the default after a failed validation included)
 * never shows another document's logo. Anything else reads as no image.
 */
export function readStorefrontBrandAssets(value: unknown, brand: StorefrontThemeBrand): StorefrontBrandAssets {
  if (!value || typeof value !== "object") return EMPTY_STOREFRONT_BRAND_ASSETS;
  const assets = value as Record<string, unknown>;
  return {
    logo: readBrandAsset(assets.logo, brand.logo),
    darkLogo: readBrandAsset(assets.darkLogo, brand.darkLogo),
    footerLogo: readBrandAsset(assets.footerLogo, brand.footerLogo),
    favicon: readBrandAsset(assets.favicon, brand.favicon),
  };
}

/**
 * The images the API resolved for a document's unit skins, by media id,
 * kept only where the document's skins name them (so a default theme drawn
 * after a failed validation shows none). Each app's schema says which of
 * a skin's values are images (lib/extensions `appSkin`).
 */
function readSkinMedia(value: unknown, theme: StorefrontThemeDocument): ReadonlyMap<string, StorefrontBrandAsset> {
  if (!Array.isArray(value) || value.length === 0) return new Map();
  const named = new Set(storefrontThemeSkinMediaCandidates(theme.apps?.skins));
  const assets = new Map<string, StorefrontBrandAsset>();
  for (const entry of value.slice(0, STOREFRONT_SKIN_IMAGES_MAX)) {
    const id = entry && typeof entry === "object" ? (entry as { id?: unknown }).id : undefined;
    const asset = typeof id === "string" && named.has(id) ? readBrandAsset(entry, id) : null;
    if (asset) assets.set(asset.id, asset);
  }
  return assets;
}

/** The request theme for a theme document and store shape (also used by render tests). */
export function requestThemeFor(
  theme: StorefrontThemeDocument,
  shape: StoreShape = EMPTY_STORE_SHAPE,
  options: { previewToken?: string | null; preview?: ThemePreviewData | null; previewEnded?: boolean; brand?: unknown; skinMedia?: unknown; languageCode?: unknown; bindings?: SettingBindingContext; degraded?: boolean; appExtensions?: unknown; sendsSms?: boolean; automatic?: AutomaticContent; page?: PageLayoutChoice; askedLayout?: string | null } = {},
): RequestTheme {
  const bindingContext = { language: storefrontLanguage(options.languageCode), ...options.bindings };
  const page = themeOfPage(theme, options.page, options.askedLayout ?? null);
  theme = boundTheme(page.theme, bindingContext);
  const resolved = resolveStorefrontTheme(theme, shape);
  return {
    theme,
    resolved,
    layout: resolved.layout,
    brand: readStorefrontBrandAssets(options.brand, theme.brand),
    skinMedia: readSkinMedia(options.skinMedia, theme),
    previewToken: options.previewToken ?? null,
    preview: options.preview ?? null,
    previewEnded: options.previewEnded ?? false,
    language: storefrontLanguage(options.languageCode),
    sendsSms: options.sendsSms ?? false,
    bindingContext,
    shape,
    automatic: options.automatic ?? NO_AUTOMATIC_CONTENT,
    degraded: options.degraded ?? false,
    objectReaders: objectReadersOf(options.appExtensions),
    layoutId: page.layoutId,
  };
}

export function resolveRequestTheme(
  astro: { request: Request; locals: object },
  layoutData: { theme?: unknown; storeShape?: unknown; brand?: unknown; skinMedia?: unknown; storefrontCopy?: { languageCode?: unknown } | null; appExtensions?: unknown; business?: unknown; categoryTree?: unknown; messaging?: { sms?: unknown } } | null | undefined,
  bindings?: SettingBindingContext,
  page?: PageLayoutChoice,
): Promise<RequestTheme> {
  const locals = astro.locals as ThemeLocals;
  locals.storefrontTheme ??= (async () => {
    const asked = requestThemePreview(astro);
    const previewToken = asked?.token ?? null;
    const resolution = asked ? await asked.resolution : null;
    const preview = resolution?.state === "live" ? resolution.preview : null;
    // A live preview renders the draft and its brand images; its validation
    // failing renders the default (without images), never the published
    // theme under a preview banner.
    const read = readStorefrontThemeDocument(preview ? preview.theme : layoutData?.theme);
    return requestThemeFor(
      preview ? read.theme : storefrontThemeWithoutSamples(read.theme),
      readStoreShape(layoutData?.storeShape),
      {
        degraded: read.degraded,
        previewToken,
        preview,
        previewEnded: resolution?.state === "ended",
        brand: preview ? preview.brand : layoutData?.brand,
        skinMedia: preview ? preview.skinMedia : layoutData?.skinMedia,
        languageCode: layoutData?.storefrontCopy?.languageCode,
        bindings,
        appExtensions: layoutData?.appExtensions,
        automatic: automaticContent(layoutData),
        sendsSms: layoutData?.messaging?.sms === true,
        ...(page ? { page } : {}),
        // Only a preview names a layout in the address: a buyer's page is the merchant's choice.
        askedLayout: preview ? new URL(astro.request.url).searchParams.get(STOREFRONT_LAYOUT_PREVIEW_QUERY) : null,
      },
    );
  })();
  return locals.storefrontTheme;
}

/**
 * Whether an HTML response drew the default theme because the API sent a
 * document this storefront cannot read. The request's one theme resolution
 * is shared with the page (resolved here first when the Layout has not yet),
 * so this reads the same document the HTML renders. A resolution that throws
 * reads as degraded: the page is then never shared-cached.
 */
export async function pageRendersDegradedTheme(
  astro: { request: Request; locals: object },
  response: Response,
  layoutData: Parameters<typeof resolveRequestTheme>[1],
): Promise<boolean> {
  if (!response.headers.get("Content-Type")?.toLowerCase().includes("text/html")) return false;
  try {
    return (await resolveRequestTheme(astro, layoutData)).degraded;
  } catch {
    return true;
  }
}

/** Object data joins the existing page part after the layout resolves. */
export function applyRequestThemeBindings(requestTheme: RequestTheme, bindings: SettingBindingContext): void {
  requestTheme.bindingContext = { ...requestTheme.bindingContext, ...bindings };
  requestTheme.theme = boundTheme(requestTheme.theme, requestTheme.bindingContext);
  requestTheme.resolved = resolveStorefrontTheme(requestTheme.theme, requestTheme.shape);
  requestTheme.layout = requestTheme.resolved.layout;
}

/** The `imageAspect` of every product card in what a page read, wherever its lists stand in it. */
function photoAspects(read: unknown, found: number[] = []): number[] {
  if (typeof read !== "object" || read === null) return found;
  const aspect = (read as { imageAspect?: unknown }).imageAspect;
  if (typeof aspect === "number") found.push(aspect);
  for (const value of Object.values(read)) photoAspects(value, found);
  return found;
}

/**
 * Settles an automatic photo frame (Theme, Style, "Product photo shape") for
 * the whole page, before anything of it draws: the shape most of its product
 * photos have, from the sizes the page's own reads already carry. A page that
 * lists products calls it with them; any other keeps the first its grid allows.
 */
export function settlePhotoFrame(requestTheme: RequestTheme, ...reads: unknown[]): void {
  if (requestTheme.theme.tokens.imageRatio !== "auto") return;
  const imageRatio = storefrontPhotoFrameOf(reads.flatMap((read) => photoAspects(read)), STOREFRONT_GRIDS[requestTheme.theme.tokens.grid].frames);
  requestTheme.theme = { ...requestTheme.theme, tokens: { ...requestTheme.theme.tokens, imageRatio } };
  requestTheme.layout = { ...requestTheme.layout, productCard: { ...requestTheme.layout.productCard, imageRatio } };
  requestTheme.resolved = { ...requestTheme.resolved, layout: requestTheme.layout };
}

function boundTheme(theme: StorefrontThemeDocument, context: SettingBindingContext): StorefrontThemeDocument {
  if (!hasSettingBindings(theme)) return theme;
  const bound = storefrontThemeDocumentSchema.safeParse(resolveDocumentBindings(theme, context, storefrontThemeDocumentSchema));
  return bound.success ? bound.data : theme;
}

const DEFAULT_REQUEST_THEME = requestThemeFor(DEFAULT_STOREFRONT_THEME);

/** The request's theme once a page or the Layout resolved it; defaults otherwise. */
export async function currentRequestTheme(locals: object): Promise<RequestTheme> {
  const pending = (locals as ThemeLocals).storefrontTheme;
  return pending ? await pending : DEFAULT_REQUEST_THEME;
}
