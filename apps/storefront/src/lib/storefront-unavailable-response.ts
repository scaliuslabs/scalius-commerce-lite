import { escapeHtml } from "@scalius/shared/html-escape";
const NO_STORE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "private, no-cache, no-store, must-revalidate",
  "Pragma": "no-cache",
  "Expires": "0",
} as const;

/** The page's own words: the storefront copy itself may be what failed to load. */
const UNAVAILABLE_COPY = {
  en: {
    title: "We'll be right back",
    message: "This page didn't load. Please try again in a moment.",
    retry: "Try again",
  },
  bn: {
    title: "একটু পরেই ফিরছি",
    message: "পেজটি লোড হয়নি। একটু পরে আবার চেষ্টা করুন।",
    retry: "আবার চেষ্টা করুন",
  },
} as const;

/** The words for a connection that asked for too many new pages (`lib/miss-limit.ts`). */
const BUSY_COPY = {
  en: {
    title: "One moment",
    message: "Too many searches came from your connection. Please try again in a minute.",
    retry: "Try again",
  },
  bn: {
    title: "একটু অপেক্ষা করুন",
    message: "আপনার সংযোগ থেকে অনেক বেশি সার্চ এসেছে। এক মিনিট পরে আবার চেষ্টা করুন।",
    retry: "আবার চেষ্টা করুন",
  },
} as const;

/** The words while the store is closed for a move or an upgrade (`DATABASE_MIGRATION_FREEZE`). */
const CLOSED_COPY = {
  en: {
    title: "We'll be right back",
    message: "Ordering is paused for a few minutes. Your cart is kept.",
    retry: "Try again",
  },
  bn: {
    title: "একটু পরেই ফিরছি",
    message: "কয়েক মিনিটের জন্য অর্ডার নেওয়া বন্ধ আছে। আপনার কার্ট ঠিকই থাকবে।",
    retry: "আবার চেষ্টা করুন",
  },
} as const;

export interface StorefrontUnavailableOptions {
  /** The page's language (`bn`, `en-GB`, …): Bangla gets Bangla, everything else English. */
  lang?: string | null;
  /** The store's name, when the layout read succeeded. */
  storeName?: string | null;
}

/**
 * The 503 page a buyer sees when the storefront's data couldn't be read.
 * Self-contained (no theme, no scripts): neutral colours in light and dark,
 * the store's name when known, and Retry reloads the same address. A
 * page-specific `message` is English and shows only on English pages.
 */
export function storefrontDataUnavailableResponse(
  message?: string,
  options: StorefrontUnavailableOptions = {},
): Response {
  const lang = options.lang?.toLowerCase().startsWith("bn") ? "bn" : "en";
  return messagePage(lang, UNAVAILABLE_COPY[lang], 503, "30", message, options);
}

/**
 * The 429 page of a visitor past the render limit: no page and no API read is
 * behind it, so it speaks the browser's language.
 */
export function storefrontBusyResponse(request: Request): Response {
  const lang = request.headers.get("Accept-Language")?.trim().toLowerCase().startsWith("bn") ? "bn" : "en";
  return messagePage(lang, BUSY_COPY[lang], 429, "60");
}

/** A closed store's answer for a page this data center cannot show: the closed page, or a line for a file. */
export function storeClosedResponse(request: Request, file = false): Response {
  if (file) return new Response("The store is closed for a few minutes.\n", { status: 503, headers: { ...NO_STORE_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60" } });
  const lang = request.headers.get("Accept-Language")?.trim().toLowerCase().startsWith("bn") ? "bn" : "en";
  return messagePage(lang, CLOSED_COPY[lang], 503, "60");
}

/** The language a page says it is in, as far as these texts go: Bangla or not; null when it names none. */
export function pageLanguage(html: string): "bn" | "en" | null {
  const lang = /<html\b[^>]*\slang=["']?([a-z]+)/i.exec(html)?.[1]?.toLowerCase();
  return lang ? (lang === "bn" ? "bn" : "en") : null;
}

/**
 * The answer while the store's database is silent and nothing stored may be shown: in the shop's language where one of
 * its pages is still at hand (`lang`), else in the browser's. A line for a file.
 */
export function storeSilentResponse(request: Request, lang: "bn" | "en" | null, file = false): Response {
  const response = file
    ? new Response("The store does not answer. Try again in a moment.\n", { status: 503, headers: { ...NO_STORE_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Retry-After": "30" } })
    : storefrontDataUnavailableResponse(undefined, { lang: lang ?? request.headers.get("Accept-Language")?.trim() });
  response.headers.set("X-Cache-Status", "UNAVAILABLE");
  return response;
}

/**
 * A stored page of a closed store, with the closed store's sentence above it in the page's language. The browser keeps
 * no copy and gets no tag, so the sentence is gone with the first page after the opening.
 */
export async function withStoreClosedNotice(page: Response): Promise<Response> {
  if (!page.headers.get("Content-Type")?.includes("text/html")) return page;
  const headers = new Headers(page.headers);
  for (const [name, value] of Object.entries(NO_STORE_HEADERS)) headers.set(name, value);
  headers.delete("ETag");
  headers.delete("Content-Length");
  if (!page.body) return new Response(null, { status: page.status, headers });
  const html = await page.text();
  const lang = pageLanguage(html) ?? "en";
  const notice = `<div role="status" lang="${lang}" style="position:relative;z-index:2147483647;padding:.75rem 1rem;background:#1a1a1a;color:#fff;font:600 1rem/1.5 system-ui,sans-serif;text-align:center">${CLOSED_COPY[lang].message}</div>`;
  return new Response(html.replace(/<body\b[^>]*>/i, (body) => body + notice), { status: page.status, headers });
}

function messagePage(
  lang: "en" | "bn",
  copy: { title: string; message: string; retry: string },
  status: number,
  retryAfter: string,
  message?: string,
  options: StorefrontUnavailableOptions = {},
): Response {
  const safeMessage = escapeHtml(lang === "en" && message ? message : copy.message);
  const storeName = options.storeName?.trim() ? escapeHtml(options.storeName.trim()) : null;
  const title = escapeHtml(storeName ? `${copy.title} · ${options.storeName?.trim()}` : copy.title);

  return new Response(
    `<!doctype html>
<html lang="${lang}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex,nofollow" />
    <title>${title}</title>
    <style>
      :root { color-scheme: light dark; --bg: #f7f7f5; --fg: #1a1a1a; --muted: #5c5c5c; --btn: #1a1a1a; --btn-fg: #fff; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans Bengali", sans-serif; }
      @media (prefers-color-scheme: dark) { :root { --bg: #161616; --fg: #f2f2f2; --muted: #b0b0b0; --btn: #f2f2f2; --btn-fg: #161616; } }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); }
      main { width: min(92vw, 32rem); text-align: center; padding: 2rem 1rem; box-sizing: border-box; }
      .store { margin: 0 0 1rem; color: var(--muted); font-size: 1rem; font-weight: 600; }
      h1 { margin: 0 0 0.75rem; font-size: clamp(1.6rem, 4vw, 2.25rem); line-height: 1.25; }
      p { margin: 0 auto 1.5rem; color: var(--muted); font-size: 1rem; line-height: 1.6; }
      a { display: inline-flex; align-items: center; justify-content: center; min-height: 2.75rem; padding: 0 1.25rem; border-radius: 0.5rem; background: var(--btn); color: var(--btn-fg); text-decoration: none; font-weight: 600; }
      a:focus-visible { outline: 3px solid #3b82f6; outline-offset: 3px; }
    </style>
  </head>
  <body>
    <main>
      ${storeName ? `<p class="store">${storeName}</p>` : ""}
      <h1>${escapeHtml(copy.title)}</h1>
      <p>${safeMessage}</p>
      <a href="">${copy.retry}</a>
    </main>
  </body>
</html>`,
    {
      status,
      headers: { ...NO_STORE_HEADERS, "Retry-After": retryAfter },
    },
  );
}
