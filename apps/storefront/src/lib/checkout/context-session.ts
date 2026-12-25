/**
 * Server-side only. The browser's storefront context: the server-owned cart
 * and checkout state every cart check, quote and order runs on (the one
 * checkout authority a buyer agent uses too). Its id and token live in one
 * HttpOnly cookie, so no script ever reads the token, and the no-JavaScript
 * checkout keeps its context like any other page.
 */
import {
  formatStorefrontContextCookie,
  parseStorefrontContextCookie,
  runStorefrontContextCheckout,
  type StorefrontContextCheckoutStep,
  type StorefrontContextSession,
} from "@scalius/shared/storefront-context-checkout";
import { apiFetch } from "@/lib/api/transport";
import { getRuntime, getRuntimePresence } from "@/lib/api/runtime";

export const STOREFRONT_CONTEXT_COOKIE = "scalius_checkout_context";
/** The API keeps a browser's context for 7 days; the cookie lives as long. */
const STOREFRONT_CONTEXT_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const API_PREFIX = "/api/v1";

/** The context this browser's request names; null when it names none. */
export function readStorefrontContextSession(cookieHeader: string | null | undefined): StorefrontContextSession | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index < 0 || part.slice(0, index).trim() !== STOREFRONT_CONTEXT_COOKIE) continue;
    try {
      return parseStorefrontContextCookie(decodeURIComponent(part.slice(index + 1).trim()));
    } catch {
      return null;
    }
  }
  return null;
}

export function storefrontContextCookieHeader(session: StorefrontContextSession): string {
  return [
    `${STOREFRONT_CONTEXT_COOKIE}=${encodeURIComponent(formatStorefrontContextCookie(session))}`,
    `Max-Age=${STOREFRONT_CONTEXT_COOKIE_MAX_AGE_SECONDS}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ].join("; ");
}

export interface StorefrontContextStepResult {
  response: Response;
  /** The Set-Cookie for a context this request started (none when the browser's own served). */
  setCookie: string | null;
}

/**
 * Puts the request's cart in the browser's context, then runs the step on
 * it. A cart asked for by a server render (the no-JavaScript checkout) is in
 * the render's presence; a browser's request names its page's. A step is never
 * retried here: a submit replays only through its own idempotency key, and a
 * check the buyer repeats.
 */
export async function runStorefrontContextStep(
  step: StorefrontContextCheckoutStep,
  request: Record<string, unknown>,
  options: {
    cookieHeader: string | null | undefined;
    headers?: Record<string, string>;
    expectedRevision?: number;
    timeout?: number;
  },
): Promise<StorefrontContextStepResult> {
  const fetchApi = (path: string, init: { method: string; headers: Record<string, string>; body?: string }) =>
    apiFetch(
      path.startsWith(API_PREFIX) ? path.slice(API_PREFIX.length) : path,
      { ...init, cache: "no-store" },
      { retries: 0, timeout: options.timeout ?? 8_000, auth: false },
    );
  // A context an earlier call of this request started or used comes first (its cookie is not back yet).
  const runtime = getRuntime();
  const presence = getRuntimePresence();
  const result = await runStorefrontContextCheckout(
    fetchApi,
    runtime?.storefrontContext ?? readStorefrontContextSession(options.cookieHeader),
    step,
    presence ? { presence, ...request } : request,
    {
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
    },
  );
  if (runtime && result.session.contextId) runtime.storefrontContext = result.session;
  return {
    response: result.response,
    setCookie: result.created ? storefrontContextCookieHeader(result.session) : null,
  };
}

/**
 * The Set-Cookie a page's response needs when this request's calls started
 * (or replaced) the browser's context; null when the cookie it sent still
 * names the context it used.
 */
export function pendingStorefrontContextCookie(cookieHeader: string | null | undefined): string | null {
  const used = getRuntime()?.storefrontContext;
  if (!used) return null;
  const sent = readStorefrontContextSession(cookieHeader);
  return sent && sent.contextId === used.contextId && sent.token === used.token
    ? null
    : storefrontContextCookieHeader(used);
}
