/**
 * The storefront's per-request runtime.
 *
 * The storefront Worker installs exactly one secret (SCALIUS_SECRET) and no
 * Wrangler vars, so every runtime value is resolved per request and kept in
 * AsyncLocalStorage:
 *
 * - Secrets: API_TOKEN is derived from the master secret on every request
 *   (HKDF is cheap; nothing is retained in module globals).
 * - Origins and merchant CSP sources: applied by the middleware from the
 *   request's layout payload (`applyPlatformOrigins`), the same cached read
 *   every page already makes, so there is no separate platform sub-request.
 *   Until then, or when that read fails, no API URL is seeded and API callers
 *   fail closed; the storefront origin stays the request origin so discovery
 *   output stays absolute.
 *
 * SSR code reads these through the getters below, never from build-time env
 * (see integrations/build-env-isolation.mjs). Client-side imports get a no-op
 * store, so every getter returns undefined in the browser.
 */
import {
  mediaHostFromUrl,
  normalizeDashboardUrl,
  normalizeMediaBaseUrl,
  normalizePlatformOriginUrl,
  publicRequestOrigin,
} from "@scalius/shared/platform-config";
import { isValidTimeZone } from "@scalius/shared/commerce-time";
import { presenceCountry } from "@scalius/shared/markets";
import { presenceMarketCountries } from "@/lib/checkout/shipping-country";
import { baseLanguage } from "@scalius/shared/locale-format";
import {
  deriveRuntimeSecret,
  readMasterSecret,
  RUNTIME_SECRET_PURPOSES,
  type MasterSecretEnvironment,
} from "@scalius/shared/runtime-secrets";
import type { LayoutData } from "./storefront";
import type { PendingReadBatch } from "./transport";
import { currentPageDependencies, type PageDependencies } from "../page-dependencies";
import { layoutPageLanguage } from "../page-language";
import { presenceOfRenderRequest } from "../render-presence";

/** Bindings and secrets the middleware hands to the request runtime. */
export interface RequestRuntimeEnv extends MasterSecretEnvironment {
  BACKEND_API?: Fetcher;
}

/** Everything one storefront request needs to reach the API and render URLs. */
export interface StorefrontRuntime {
  BACKEND_API?: Fetcher;
  /** The buyer's storefront context this request used (`checkout/context-session.ts`): later calls reuse it. */
  storefrontContext?: { contextId: string; token: string };
  /** Public API URL including the /api/v1 prefix. */
  PUBLIC_API_URL?: string;
  /** Public API origin without the /api/v1 prefix. */
  PUBLIC_API_BASE_URL?: string;
  /** Host[:port] of the platform media base, for CSP and image host checks. */
  CDN_DOMAIN_URL?: string;
  /** Public media base URL from platform settings (R2 custom domain). */
  MEDIA_URL?: string;
  /** The capacity serves photos from the store's own origin (layout `platform.sameOriginMedia`). */
  SAME_ORIGIN_MEDIA?: boolean;
  /** Admin dashboard origin. */
  DASHBOARD_URL?: string;
  IMAGE_CDN_BASE_URL?: string;
  IMAGE_CDN_CANONICAL_HOST_ALIASES?: string[];
  /** On a buyer's private page: the origins its images may come from (`privateImageOrigins`); absent elsewhere. */
  PRIVATE_IMAGE_ORIGINS?: string[];
  /** Absolute storefront origin; platform setting or the request origin. */
  STOREFRONT_URL?: string;
  /** Derived service token used to obtain the storefront API JWT. */
  API_TOKEN?: string;
  /** Merchant CSP sources from the layout payload (Settings -> Security). */
  CSP_ALLOWED_DOMAINS?: string;
  CSP_IMAGE_SOURCES?: string;
  /** The store's IANA time zone from the layout payload (Settings -> Store details). */
  STORE_TIME_ZONE?: string;
  /**
   * The page's country from the layout payload: the presence's (`en-in` is
   * IN), else the backup market's. Numbers and dates are written as there.
   */
  STORE_REGION?: string;
  /** The countries the page's market sells to, from the layout payload: which a bare phone number can be of. */
  STORE_PHONE_COUNTRIES?: string[];
  /**
   * The page's language (`<html lang>`: `bn`, `de`), from the layout payload:
   * amounts, counts and dates are written in it, as the page's scripts write
   * them. The store's own words follow it where it has them (`storefrontLanguage`).
   */
  STORE_LANGUAGE?: string;
  /**
   * The subfolder presence this render is in (`en-in`), from the header only
   * the gateway sets; absent for the root (the backup market).
   */
  MARKET_PRESENCE?: string;
  /** The request's single layout read, shared by the middleware and pages. */
  layout?: Promise<LayoutData | null>;
  /** Request-local read coalescing. Never share in-flight I/O across requests. */
  inflightReads?: Map<string, Promise<unknown>>;
  /** Public reads waiting to be sent together (see transport `joinReadBatch`). */
  readBatch?: PendingReadBatch | null;
  /**
   * The dependency proof the gateway collects for a frontier-validated page
   * (`page-dependencies.ts`); absent when the page is not stored that way.
   */
  pageDependencies?: PageDependencies;
  /**
   * The buyer's address (`cf-connecting-ip`, set by Cloudflare's edge or a
   * verified front proxy), forwarded on every API call made for the buyer so
   * the API's limits charge the buyer, never the storefront as a whole.
   */
  CLIENT_ADDRESS?: string;
  /**
   * Fires when the buyer this render answers disconnects (`request.signal`,
   * compatibility flag `enable_request_signal`): the render's API reads stop
   * with it (transport `apiFetch`, `resolveBackendTarget`). A render the page
   * cache shares or stores runs on a request without it (`toPublicCacheRequest`),
   * so other buyers never lose a render to one buyer leaving.
   */
  REQUEST_SIGNAL?: AbortSignal;
  /** Request-local API credential derived from the current request bindings. */
  apiJwt?: {
    token: string | null;
    expiresAt: number | null;
    refresh: Promise<string | null> | null;
  };
}

// AsyncLocalStorage is only available server-side (Cloudflare Workers / Node).
// Client-side imports of this module get a no-op stub that returns undefined.
interface AsyncLocalStorageLike<T> {
  getStore(): T | undefined;
  run<R>(store: T, fn: () => R): R;
}

let _als: AsyncLocalStorageLike<StorefrontRuntime>;

if (import.meta.env.SSR) {
  // Dynamic import avoids Vite bundling node:async_hooks for the client
  const { AsyncLocalStorage } = await import("node:async_hooks");
  _als = new AsyncLocalStorage<StorefrontRuntime>();
} else {
  // Client-side stub — getStore() always returns undefined
  _als = {
    getStore: () => undefined,
    run: <R>(_store: StorefrontRuntime, fn: () => R) => fn(),
  };
}

let _workerEnv: AsyncLocalStorageLike<unknown>;
if (import.meta.env.SSR) {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  _workerEnv = new AsyncLocalStorage<unknown>();
} else {
  _workerEnv = { getStore: () => undefined, run: <R>(_env: unknown, fn: () => R) => fn() };
}

/** Runs one request with the Worker `env` the gateway received, so no module binds to one store's env. */
export function runWithWorkerEnv<R>(env: unknown, fn: () => R): R {
  return _workerEnv.run(env, fn);
}

/** The current request's Worker `env`; undefined outside the gateway (local dev, tests). */
export function getWorkerEnv<T = Env>(): T | undefined {
  return _workerEnv.getStore() as T | undefined;
}

/** The request-scoped runtime store. Seeded by runWithRequestRuntime(). */
export const requestRuntime: AsyncLocalStorageLike<StorefrontRuntime> = _als;

/** The current request's runtime, or undefined outside a seeded request. */
export function getRuntime(): StorefrontRuntime | undefined {
  return requestRuntime.getStore();
}

/**
 * Renders the rest of this request for a market presence its URL does not
 * name: the theme editor's preview-only routes draw for the market the
 * editor previews. A layout read already made for the root is dropped, so
 * the next read is the presence's (its currency and language).
 */
export function renderForPresence(presence: string): void {
  const runtime = getRuntime();
  if (!runtime || runtime.MARKET_PRESENCE === presence) return;
  runtime.MARKET_PRESENCE = presence;
  runtime.layout = undefined;
}

/** Returns the public API URL including /api/v1 from the per-request runtime. */
export function getRuntimeApiUrl(): string | undefined {
  return getRuntime()?.PUBLIC_API_URL;
}

/** Returns the public API origin (no /api/v1) from the per-request runtime. */
export function getRuntimeApiBaseUrl(): string | undefined {
  return getRuntime()?.PUBLIC_API_BASE_URL;
}

/** Returns the platform media host[:port] from the per-request runtime. */
export function getRuntimeCdnDomain(): string | undefined {
  return getRuntime()?.CDN_DOMAIN_URL;
}

/** Returns the platform media base URL from the per-request runtime. */
export function getRuntimeMediaUrl(): string | undefined {
  return getRuntime()?.MEDIA_URL;
}

/** Whether the capacity serves photos from the store's own origin. */
export function getRuntimeSameOriginMedia(): boolean {
  return getRuntime()?.SAME_ORIGIN_MEDIA === true;
}

/** The subfolder presence this render is in, or null for the root (MARKETS-DESIGN D4). */
export function getRuntimePresence(): string | null {
  return getRuntime()?.MARKET_PRESENCE ?? null;
}

/** Returns the dashboard origin from the per-request runtime. */
export function getRuntimeDashboardUrl(): string | undefined {
  return getRuntime()?.DASHBOARD_URL;
}

export interface RuntimeImageCdnPolicy {
  canonicalCdnUrl?: string;
  canonicalHostAliases?: string[];
}

/** Applies dashboard-loaded media settings to the current SSR request runtime. */
export function setRuntimeImageCdnPolicy(
  policy: RuntimeImageCdnPolicy | null | undefined,
): void {
  const store = getRuntime();
  if (!store || !policy) return;

  store.IMAGE_CDN_BASE_URL = policy.canonicalCdnUrl || undefined;
  store.IMAGE_CDN_CANONICAL_HOST_ALIASES = Array.isArray(
    policy.canonicalHostAliases,
  )
    ? policy.canonicalHostAliases
    : [];
}

/** Marks the request a private page: its images load only from these origins (others draw the placeholder). */
export function setRuntimePrivateImageOrigins(origins: string[]): void {
  const store = getRuntime();
  if (store) store.PRIVATE_IMAGE_ORIGINS = origins;
}

export function getRuntimePrivateImageOrigins(): string[] | undefined {
  return getRuntime()?.PRIVATE_IMAGE_ORIGINS;
}

export function getRuntimeImageCdnBaseUrl(): string | undefined {
  return getRuntime()?.IMAGE_CDN_BASE_URL;
}

export function getRuntimeImageCdnCanonicalHostAliases(): string[] {
  return getRuntime()?.IMAGE_CDN_CANONICAL_HOST_ALIASES ?? [];
}

/**
 * Returns the absolute storefront origin seeded by the middleware (platform
 * setting, or the request origin when the setting is empty), with any
 * trailing slash stripped. Empty outside the middleware scope.
 */
export function getRuntimeStorefrontUrl(): string {
  const alsUrl = getRuntime()?.STOREFRONT_URL;
  return alsUrl ? alsUrl.replace(/\/$/, "") : "";
}

/** Returns the derived service API token from the per-request runtime. */
export function getRuntimeApiToken(): string | undefined {
  return getRuntime()?.API_TOKEN;
}

/** Returns the BACKEND_API service binding captured for the current request. */
export function getRuntimeBackendApi(): Fetcher | undefined {
  return getRuntime()?.BACKEND_API;
}

/** Returns the request-local in-flight read map used to coalesce reads. */
export function getRuntimeInflightReads():
  | Map<string, Promise<unknown>>
  | undefined {
  return getRuntime()?.inflightReads;
}

function optional(value: string | null | undefined): string | undefined {
  return value || undefined;
}

/**
 * Seeds the current request's platform origins and merchant CSP sources from
 * its layout payload. Malformed values are dropped rather than trusted, and an
 * empty storefront setting keeps the request origin.
 */
export function applyPlatformOrigins(
  layout: Pick<LayoutData, "platform" | "cspAllowedDomains" | "cspImageSources" | "timeZone" | "markets" | "storefrontCopy"> | null | undefined,
): void {
  const store = getRuntime();
  if (!store) return;
  // The normalizers accept unknown input, so a malformed payload is dropped.
  const platform: NonNullable<LayoutData["platform"]> = layout?.platform ?? {};
  const apiUrl = optional(normalizePlatformOriginUrl(platform.apiUrl));
  const mediaUrl = optional(normalizeMediaBaseUrl(platform.mediaUrl));
  store.STOREFRONT_URL =
    optional(normalizePlatformOriginUrl(platform.storefrontUrl)) ??
    store.STOREFRONT_URL;
  store.PUBLIC_API_BASE_URL = apiUrl;
  store.PUBLIC_API_URL = apiUrl ? `${apiUrl}/api/v1` : undefined;
  // The dashboard may live below a path prefix on a shared host; keep it.
  store.DASHBOARD_URL = optional(normalizeDashboardUrl(platform.dashboardUrl));
  store.MEDIA_URL = mediaUrl;
  store.SAME_ORIGIN_MEDIA = platform.sameOriginMedia === true;
  store.CDN_DOMAIN_URL = mediaUrl ? optional(mediaHostFromUrl(mediaUrl)) : undefined;
  const cspAllowedDomains = layout?.cspAllowedDomains;
  store.CSP_ALLOWED_DOMAINS =
    typeof cspAllowedDomains === "string" ? cspAllowedDomains : "";
  store.CSP_IMAGE_SOURCES = typeof layout?.cspImageSources === "string" ? layout.cspImageSources : "";
  const timeZone = layout?.timeZone;
  store.STORE_TIME_ZONE = isValidTimeZone(timeZone) ? timeZone : undefined;
  const presence = store.MARKET_PRESENCE;
  // A market's subfolder names its country; the root and a language subfolder are the backup's.
  const country = presenceCountry(presence)
    ?? layout?.markets?.markets.find((market) => market.isBackup)?.countries[0];
  store.STORE_REGION = country && /^[A-Z]{2}$/.test(country) ? country : undefined;
  store.STORE_PHONE_COUNTRIES = layout?.markets?.markets.length ? presenceMarketCountries(layout.markets, presence) : undefined;
  store.STORE_LANGUAGE = layout?.storefrontCopy?.languageCode || layout?.markets
    ? baseLanguage(layoutPageLanguage(layout, presence ?? null))
    : undefined;
}

/**
 * A same-origin endpoint that renders markup for a page's script (a
 * conversation's new rows) writes it in that page's language, which the
 * script sends (`lang`), instead of reading the layout again. A layout read
 * already seeded wins.
 */
export function seedRuntimeStoreLanguage(code: unknown): void {
  const store = getRuntime();
  if (!store || store.STORE_LANGUAGE || typeof code !== "string") return;
  const language = baseLanguage(code);
  if (/^[a-z]{2}$/.test(language)) store.STORE_LANGUAGE = language;
}

/** This page's language, seeded from this request's layout payload, if any. */
export function getRuntimeStoreLanguage(): string | undefined {
  return getRuntime()?.STORE_LANGUAGE;
}

/** The page's country seeded from this request's layout payload, if any. */
export function getRuntimeStoreRegion(): string | undefined {
  return getRuntime()?.STORE_REGION;
}

/** The page market's countries seeded from this request's layout payload, if any. */
export function getRuntimePhoneCountries(): string[] | undefined {
  const countries = getRuntime()?.STORE_PHONE_COUNTRIES;
  return countries?.length ? countries : undefined;
}

/** The store's time zone seeded from this request's layout payload, if any. */
export function getRuntimeStoreTimeZone(): string | undefined {
  return getRuntime()?.STORE_TIME_ZONE;
}

/** Merchant image hosts (images only) seeded from this request's layout payload. */
export function getRuntimeCspImageSources(): string {
  return getRuntime()?.CSP_IMAGE_SOURCES ?? "";
}

/** Merchant CSP sources seeded from this request's layout payload. */
export function getRuntimeCspAllowedDomains(): string {
  return getRuntime()?.CSP_ALLOWED_DOMAINS ?? "";
}

/**
 * Derives the tokens this deployment uses from the single installed master
 * secret. Returns an empty object when the secret is missing or too short, so
 * every caller fails closed instead of guessing a credential.
 */
async function deriveRuntimeTokens(
  env: RequestRuntimeEnv | null | undefined,
): Promise<Pick<StorefrontRuntime, "API_TOKEN">> {
  const master = readMasterSecret(env);
  if (!master) return {};
  return {
    API_TOKEN: await deriveRuntimeSecret(master, RUNTIME_SECRET_PURPOSES.API_TOKEN),
  };
}

/**
 * Builds the runtime for one request: derived secrets, with the request
 * origin as the storefront origin until `applyPlatformOrigins` runs.
 */
export async function createRequestRuntime(
  request: Request,
  env: RequestRuntimeEnv | null | undefined,
): Promise<StorefrontRuntime> {
  return {
    BACKEND_API: env?.BACKEND_API,
    STOREFRONT_URL: optional(publicRequestOrigin(request.url)),
    MARKET_PRESENCE: presenceOfRenderRequest(request) ?? undefined,
    CLIENT_ADDRESS: optional(request.headers.get("cf-connecting-ip")?.trim()),
    REQUEST_SIGNAL: request.signal,
    ...(await deriveRuntimeTokens(env)),
    inflightReads: new Map<string, Promise<unknown>>(),
    pageDependencies: currentPageDependencies(),
    apiJwt: { token: null, expiresAt: null, refresh: null },
  };
}

/**
 * Seeds the request runtime and runs the rest of the request inside it.
 * Nothing is read from Wrangler vars or build-time env, and nothing is
 * retained across requests.
 */
export async function runWithRequestRuntime<R>(
  request: Request,
  env: RequestRuntimeEnv | null | undefined,
  fn: () => R,
): Promise<Awaited<R>> {
  const store = await createRequestRuntime(request, env);
  return await requestRuntime.run(store, fn);
}
