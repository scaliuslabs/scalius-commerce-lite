/**
 * Subfolder presences at the storefront edge (docs/MARKETS-DESIGN.md D4,
 * "Step 2 implemented"). One route tree serves every presence:
 *
 * - The gateway strips the presence (`/en-in/products/x` renders
 *   `/products/x`) and tells the render which presence it is in through a
 *   header only the gateway sets (`PRESENCE_HEADER`); the page cache key
 *   keeps the presence, so each presence has its own entries.
 * - The rendered response is localized once, before it is stored: every
 *   same-origin page link, form action and way back (`returnTo`; merchant
 *   menus, rich text, theme sections and app output included) and every
 *   redirect `Location` stay inside the presence. Root responses are never touched, so a store with
 *   one presence serves exactly today's bytes. Links that name another
 *   presence on purpose (`hreflang`) are left alone.
 * - Client code that builds URLs uses the same rule (`pagePath`,
 *   lib/presence-url.ts).
 * - A buyer's explicit choice (the `localization` cookie) may redirect a
 *   top-level navigation to the same page under the chosen presence. The
 *   presence matrix is read only when the URL's presence differs from the
 *   cookie's, so the steady state costs nothing.
 */
import { MARKET_SELECTION_COOKIE, readMarketSelectionCookie } from "@scalius/shared/market-selection";
import {
  isCrawlerUserAgent,
  isPresenceServedPath,
  isStorefrontPagePath,
  isTopLevelNavigation,
  presenceHref,
  presenceOfPath,
  resolveMarket,
  stripPresencePath,
  type MarketMatrix,
} from "@scalius/shared/markets";
import { PRIVATE_NO_STORE_CACHE_CONTROL } from "./cache-policy";
import { canonicalRedirect } from "./canonical-redirect";
import { PRESENCE_HEADER } from "./render-presence";

/** The request without any presence header a client sent. */
export function withoutInboundPresence(request: Request): Request {
  if (!request.headers.has(PRESENCE_HEADER)) return request;
  const next = new Request(request);
  next.headers.delete(PRESENCE_HEADER);
  return next;
}

/** The URL with its presence removed (`/en-in/x?y` → `/x?y`). */
export function logicalUrl(url: URL): URL {
  const presence = presenceOfPath(url.pathname);
  if (!presence) return url;
  const next = new URL(url);
  next.pathname = stripPresencePath(url.pathname, presence);
  return next;
}

/** The path a presence URL keeps for its cache key and links: the raw prefix, for pages and discovery files alike. */
export function withPresencePrefix(presence: string | null, path: string): string {
  if (!presence) return path;
  return `/${presence}${path === "/" ? "" : path.startsWith("/?") ? path.slice(1) : path}`;
}

/**
 * What a presence URL renders: null for a root URL, `not_found` for a path a
 * presence does not serve (assets, APIs, robots, UCP), else the request Astro
 * renders, with the presence header.
 */
export function presenceRenderTarget(request: Request): { presence: string; render: Request } | "not_found" | null {
  const url = new URL(request.url);
  const presence = presenceOfPath(url.pathname);
  if (!presence) return null;
  const pathname = stripPresencePath(url.pathname, presence);
  if (!isPresenceServedPath(pathname)) return "not_found";
  url.pathname = pathname;
  const render = new Request(url.toString(), request);
  render.headers.set(PRESENCE_HEADER, presence);
  return { presence, render };
}

/** Marks a redirect out of a presence no active market holds; only `localizePresenceResponse` reads it. */
const PRESENCE_GONE_HEADER = "X-Scalius-Presence-Gone";

/**
 * What a presence no active market holds answers: a market the merchant
 * paused, deleted or gave another address leaves its links in mails, ads,
 * feeds and open tabs, so a page's address leads to the same page where
 * `gonePresenceTarget` says. For good (301) when the address was changed, and
 * then its sitemaps and feeds follow too; else for now (302), and never a
 * feed, which would carry another market's prices. A form post is a 404.
 */
export function gonePresenceResponse(
  method: string,
  logical: URL,
  target: { presence: string; moved: boolean } = { presence: "", moved: false },
): Response {
  // Never stored: the merchant may change the address back.
  const headers = { "Cache-Control": PRIVATE_NO_STORE_CACHE_CONTROL };
  const leads = target.moved ? isPresenceServedPath(logical.pathname) : isStorefrontPagePath(logical.pathname);
  if ((method !== "GET" && method !== "HEAD") || !leads) return new Response(null, { status: 404, headers });
  return new Response(null, {
    status: target.moved ? 301 : 302,
    headers: { ...headers, Location: `${withPresencePrefix(target.presence, logical.pathname)}${logical.search}`, [PRESENCE_GONE_HEADER]: "1" },
  });
}

/** The minimum of the Workers HTMLRewriter this module uses. */
export interface PresenceElement {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}
export interface PresenceRewriter {
  on(selector: string, handlers: { element(element: PresenceElement): void }): PresenceRewriter;
  transform(response: Response): Response;
}

function workersRewriter(): PresenceRewriter {
  const Rewriter = (globalThis as { HTMLRewriter?: new () => PresenceRewriter }).HTMLRewriter;
  if (!Rewriter) throw new Error("HTMLRewriter is not available outside the Workers runtime.");
  return new Rewriter();
}

/**
 * Elements whose link attribute `presenceHref` may change, one selector list
 * per attribute. lol-html filters natively, so the rest never cross into JS:
 * an alternate of another presence (`hreflang`) names it on purpose, and a
 * fragment, `mailto:` or `tel:` link is never a page. Each element callback
 * costs workerd about 5 µs, more than its JS; each value-prefix test costs an
 * attribute scan on every element, so only these common prefixes are tested.
 */
const PRESENCE_LINK_SELECTORS: ReadonlyArray<readonly [attribute: string, selector: string]> = [
  ...([
    ["href", ["a", "area"]],
    ["action", ["form"]],
    ["formaction", ["button", "input"]],
  ] as const).map(([attribute, tags]) => [
    attribute,
    tags
      .map((tag) => `${tag}[${attribute}]:not([hreflang]):not([${attribute}^="#"]):not([${attribute}^="mailto:" i]):not([${attribute}^="tel:" i])`)
      .join(", "),
  ] as const),
  // The page a form comes back to after a post to the API, which knows no presence: its answer leads where this says.
  ["value", 'input[name="returnTo"][value^="/"]'],
];

/**
 * The response with every same-origin page link, form action and redirect
 * under the presence. HTML streams through the rewriter; other bodies pass
 * unchanged. `rewriter` is the Workers HTMLRewriter (injected in tests).
 */
export function localizePresenceResponse(
  response: Response,
  presence: string,
  origin: string,
  rewriter: () => PresenceRewriter = workersRewriter,
): Response {
  const headers = new Headers(response.headers);
  const location = headers.get("Location");
  if (location && headers.has(PRESENCE_GONE_HEADER)) {
    headers.delete(PRESENCE_GONE_HEADER);
    // On this origin even when the path starts with "//".
    headers.set("Location", `${origin}${location}`);
    return new Response(null, { status: response.status, headers });
  }
  if (location) headers.set("Location", presenceHref(presence, location, origin));
  const link = headers.get("Link");
  if (link) {
    headers.set("Link", link.replace(/<([^>]+)>/g, (_match, target: string) => `<${presenceDiscoveryHref(presence, target, origin)}>`));
  }
  const localized = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  if (!(headers.get("Content-Type") ?? "").toLowerCase().includes("text/html") || !response.body) return localized;
  let html = rewriter();
  for (const [attribute, selector] of PRESENCE_LINK_SELECTORS) {
    html = html.on(selector, {
      element(element) {
        const value = element.getAttribute(attribute);
        if (value === null) return;
        const next = presenceHref(presence, value, origin);
        if (next !== value) element.setAttribute(attribute, next);
      },
    });
  }
  return html.transform(localized);
}

/** A same-origin discovery or page URL under the presence (a feed's next page). */
function presenceDiscoveryHref(presence: string, href: string, origin: string): string {
  try {
    const url = new URL(href, origin);
    if (url.origin !== origin || presenceOfPath(url.pathname) !== null) return href;
    if (!isPresenceServedPath(url.pathname)) return href;
    return `${url.origin}${withPresencePrefix(presence, url.pathname)}${url.search}${url.hash}`;
  } catch {
    return href;
  }
}

/** The request as the click it was loaded ahead of; a `<link rel="prefetch">` or a fetch still names no navigation. */
function withoutPurpose({ method, headers: sent }: Request): { method: string; headers: Headers } {
  const headers = new Headers(sent);
  if (headers.get("Sec-Fetch-Mode") === "navigate") headers.delete("Sec-Purpose");
  return { method, headers };
}

/**
 * A buyer who chose a market (the `localization` cookie) and navigates to a
 * page of another presence is sent to the same page under the chosen one.
 * Never a crawler, a fetch, a discovery file or a POST; the matrix is read
 * only when the cookie's presence differs from the URL's. A page the browser
 * loads ahead (speculation rules) is the page the buyer then sees, so it is
 * redirected like the click it stands for.
 */
export async function marketChoiceRedirect(
  request: Request,
  readMatrix: () => Promise<MarketMatrix | null>,
): Promise<Response | null> {
  const selection = readMarketSelectionCookie(request.headers.get("Cookie"));
  if (!selection) return null;
  const url = new URL(request.url);
  const urlPresence = presenceOfPath(url.pathname) ?? "";
  if (selection.presence === urlPresence) return null;
  if (!isTopLevelNavigation(withoutPurpose(request)) || isCrawlerUserAgent(request.headers.get("User-Agent"))) return null;
  const matrix = await readMatrix().catch(() => null);
  if (!matrix) return null;
  const resolution = resolveMarket(matrix, {
    surface: "page",
    pathname: url.pathname,
    search: url.search,
    selection,
    crawler: false,
    navigation: true,
  });
  if (!resolution.redirect) return null;
  return canonicalRedirect(url, resolution.redirect.location, 302, {
    "Cache-Control": "private, no-store",
    "X-Market-Redirect": resolution.redirect.reason,
  });
}

/** The cookie the market selector sets: a country and the presence it resolved to, for a year. */
export function marketSelectionCookieHeader(value: string, secure: boolean): string {
  return `${MARKET_SELECTION_COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? "; Secure" : ""}`;
}
