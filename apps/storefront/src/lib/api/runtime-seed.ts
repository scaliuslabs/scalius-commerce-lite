// Server only: fills the per-request runtime (./runtime.ts, which every buyer
// page's scripts import too) from the Worker's secret, the request and the layout payload.
import {
  mediaHostFromUrl,
  normalizeDashboardUrl,
  normalizeMediaBaseUrl,
  normalizePlatformOriginUrl,
  publicRequestOrigin,
} from "@scalius/shared/platform-config";
import { isValidTimeZone } from "@scalius/shared/commerce-time";
import { presenceCountry } from "@scalius/shared/markets";
import { homeCountry } from "@scalius/shared/place-fields";
import { presenceMarketCountries } from "@/lib/checkout/shipping-country";
import { baseLanguage } from "@scalius/shared/locale-format";
import { deriveRuntimeSecret, readMasterSecret, RUNTIME_SECRET_PURPOSES } from "@scalius/shared/runtime-secrets";
import type { LayoutData } from "./storefront";
import { currentPageDependencies } from "../page-dependencies";
import { layoutPageLanguage } from "../page-language";
import { presenceOfRenderRequest } from "../render-presence";
import { getRuntime, requestRuntime, type RequestRuntimeEnv, type StorefrontRuntime } from "./runtime";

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
    ?? homeCountry(layout?.markets?.markets.find((market) => market.isBackup)?.countries ?? []);
  store.STORE_REGION = country && /^[A-Z]{2}$/.test(country) ? country : undefined;
  store.STORE_PHONE_COUNTRIES = layout?.markets?.markets.length ? presenceMarketCountries(layout.markets, presence) : undefined;
  store.STORE_LANGUAGE = layout?.storefrontCopy?.languageCode || layout?.markets
    ? baseLanguage(layoutPageLanguage(layout, presence ?? null))
    : undefined;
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
