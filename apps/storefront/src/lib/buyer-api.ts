// The storefront server's calls to the API for one buyer: the account pages,
// downloads, reviews, conversations and warranties all prove the buyer, call
// and answer through here.
//
// Credentials: the account session travels as the `cs_tok` cookie only; a
// guest order's receipt proof is read from its httpOnly cookie and sent only
// as the X-Receipt-Token header. Neither enters a URL, a response body or a
// log line, and a failed call logs the caller's name and the error's class.
import { resolveBackendTarget } from "@/lib/api/transport";
import { readBoundedForm, type BoundedBody } from "@/lib/bounded-body";
import { readOrderReceiptCookie } from "@/lib/order-receipt-cookie";

export const READ_TIMEOUT_MS = 6_000;
export const WRITE_TIMEOUT_MS = 10_000;

const SESSION_COOKIE_PATTERN = /(?:^|;\s*)(cs_tok=[^;]+)/;

/** Only the account session cookie, never the rest of the buyer's cookies. */
export function sessionCookieOf(request: Request): string | null {
  return request.headers.get("cookie")?.match(SESSION_COOKIE_PATTERN)?.[1] ?? null;
}

/** What a buyer reaches something with: the account session, or one order's receipt proof. */
export type BuyerAccess = { kind: "account" } | { kind: "receipt"; orderId: string };

/** API headers with the buyer's address (the API's rate limits see the buyer, not this Worker). */
export function buyerHeaders(request: Request): Headers {
  const headers = new Headers({ Accept: "application/json" });
  const connectingIp = request.headers.get("cf-connecting-ip");
  if (connectingIp) headers.set("cf-connecting-ip", connectingIp);
  return headers;
}

/** API headers proving the buyer for this access, or null when this browser has no such proof. */
export function buyerProofHeaders(request: Request, access: BuyerAccess): Headers | null {
  const headers = buyerHeaders(request);
  const proof = access.kind === "receipt"
    ? readOrderReceiptCookie(request.headers.get("cookie"), access.orderId)
    : sessionCookieOf(request);
  if (!proof) return null;
  headers.set(access.kind === "receipt" ? "X-Receipt-Token" : "Cookie", proof);
  return headers;
}

/** One API call; null when the API could not be reached in time. `area` names the caller in the log. */
export async function callBuyerApi(area: string, path: string, init: RequestInit, timeoutMs: number): Promise<Response | null> {
  const target = resolveBackendTarget(path);
  if (!target) return null;
  try {
    return await target.fetch(target.url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    console.warn(`[${area}] API call failed:`, error instanceof Error ? error.name : "unknown");
    return null;
  }
}

/** The `data` object of a successful API answer, else null. */
export async function envelopeData<T = Record<string, unknown>>(response: Response): Promise<T | null> {
  const payload = await response.json().catch(() => null) as { success?: unknown; data?: unknown } | null;
  return payload && payload.success === true && payload.data && typeof payload.data === "object"
    ? payload.data as T
    : null;
}

/** A posted form (urlencoded or multipart) of at most `maxBytes`. */
export async function readPostedForm(request: Request, maxBytes: number): Promise<BoundedBody<FormData>> {
  const type = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!type.startsWith("multipart/form-data") && !type.startsWith("application/x-www-form-urlencoded")) return { ok: false, reason: "invalid" };
  return readBoundedForm(request, maxBytes);
}

export const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const;

export function privateRedirect(location: string): Response {
  return new Response(null, { status: 303, headers: { Location: location, ...PRIVATE_HEADERS } });
}

export function privateJson(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...PRIVATE_HEADERS } });
}
