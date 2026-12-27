/**
 * The browser's side of the one checkout authority: the storefront's cart and
 * checkout run on a server-owned storefront context (the same one a buyer
 * agent drives). The storefront keeps the context's id and token in the
 * buyer's HttpOnly cookie; each cart check, quote and order first puts the
 * cart it holds in the context (`storefront.context.sync`, no write when
 * nothing changed), then asks the context's own operation.
 *
 * `runStorefrontContextCheckout` is that sequence, transport-free: the
 * storefront's proxies call it with their API transport, tests with the app.
 */

export const STOREFRONT_CONTEXT_TOKEN_HEADER = "X-Storefront-Context-Token";
/** A browser's consent and first-party tracking ids, beside its order (read by the API from a browser's submit only). */
export const STOREFRONT_TRACKING_SIGNALS_HEADER = "X-Storefront-Tracking-Signals";
/** Where a browser's buyer came from (order-visit.ts), percent-encoded. */
export const STOREFRONT_VISIT_HEADER = "X-Storefront-Visit";

const CONTEXTS_PATH = "/api/v1/storefront/agent-contexts";
const CONTEXT_ID_PATTERN = /^asc_[A-Za-z0-9_-]{20}$/;
const CONTEXT_TOKEN_PATTERN = /^sbt_[A-Za-z0-9_-]{43}$/;

/** A browser's context, as its cookie names it. */
export interface StorefrontContextSession {
  contextId: string;
  token: string;
}

export type StorefrontContextCheckoutStep = "validate" | "quote" | "submit";

/** The fields of a checkout request that are the context's state, not the step's input. */
const STATE_FIELDS = [
  "items",
  "shippingCountryCode",
  "city",
  "zone",
  "area",
  "shippingAdminArea",
  "shippingPostalCode",
  "shippingMethodId",
  "discountCodes",
  "presence",
] as const;

/**
 * Fields a storefront request may carry that no context step takes: what the
 * context prices itself, the checkout id (a submit's key), and the delivery
 * place names the form shows beside its ids.
 */
const DROPPED_FIELDS = new Set(["inventoryPool", "shippingCharge", "checkoutRequestId", "cityName", "zoneName", "areaName"]);

/** The cookie value of a session (`<context id>.<token>`), and back; null for anything else. */
export function formatStorefrontContextCookie(session: StorefrontContextSession): string {
  return `${session.contextId}.${session.token}`;
}

export function parseStorefrontContextCookie(value: string | null | undefined): StorefrontContextSession | null {
  if (!value) return null;
  const dot = value.indexOf(".");
  if (dot < 0) return null;
  const contextId = value.slice(0, dot);
  const token = value.slice(dot + 1);
  return CONTEXT_ID_PATTERN.test(contextId) && CONTEXT_TOKEN_PATTERN.test(token) ? { contextId, token } : null;
}

/**
 * Splits a storefront checkout request (the shape the storefront's checkout
 * builds: the cart's items, the delivery selection, the codes and the
 * presence beside the buyer's facts) into the context state and the step's
 * own input. A submit's `checkoutRequestId` becomes its idempotency key.
 */
export function splitStorefrontCheckoutRequest(
  step: StorefrontContextCheckoutStep,
  request: Record<string, unknown>,
): { state: Record<string, unknown>; input: Record<string, unknown> } {
  const state: Record<string, unknown> = {};
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(request)) {
    if ((STATE_FIELDS as readonly string[]).includes(key)) state[key] = value;
    else if (!DROPPED_FIELDS.has(key)) input[key] = value;
  }
  if (step === "submit" && typeof request.checkoutRequestId === "string" && input.idempotencyKey === undefined) {
    input.idempotencyKey = request.checkoutRequestId;
  }
  if (!Array.isArray(state.items)) state.items = [];
  return { state, input };
}

export interface StorefrontContextFetch {
  (path: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Response>;
}

export interface StorefrontContextCheckoutResult {
  response: Response;
  /** The session the request ran on: new when the cookie named none, or one that had expired. */
  session: StorefrontContextSession;
  created: boolean;
}

async function createContext(fetchApi: StorefrontContextFetch, headers: Record<string, string>): Promise<StorefrontContextSession | Response> {
  const response = await fetchApi(`${CONTEXTS_PATH}/browser`, { method: "POST", headers });
  if (!response.ok) return response;
  const body = await response.json() as { data?: { context?: { id?: unknown }; token?: unknown } };
  const session = { contextId: String(body.data?.context?.id ?? ""), token: String(body.data?.token ?? "") };
  if (!CONTEXT_ID_PATTERN.test(session.contextId) || !CONTEXT_TOKEN_PATTERN.test(session.token)) {
    throw new Error("The storefront context could not be started.");
  }
  return session;
}

/** The API's one code for a context that takes no more requests: missing, not this browser's, closed or expired. */
export const STOREFRONT_CONTEXT_UNAVAILABLE_CODE = "storefront_context_unavailable";
const REVISION_CONFLICT_CODE = "agent_storefront_context_revision_conflict";

async function refusedWith(response: Response, code: string): Promise<boolean> {
  if (response.ok) return false;
  const body = await response.clone().json().catch(() => null) as { error?: { code?: unknown } } | null;
  return body?.error?.code === code;
}

async function revisionOf(response: Response): Promise<number> {
  const body = await response.json() as { data?: { revision?: unknown } };
  return typeof body.data?.revision === "number" ? body.data.revision : 0;
}

/**
 * Runs a checkout step on the browser's context, starting one when the
 * cookie names none (or one that can no longer be used: the cart is the
 * browser's, so nothing is lost).
 *
 * - `validate` checks the cart the request carries against the context and
 *   stores nothing: the cart page, the drawer and a line being added ask
 *   about the cart the browser holds, as often as they like.
 * - `quote` puts the request's cart in the context (no write when nothing
 *   changed) and quotes at that revision; a concurrent request that moved the
 *   context in between puts it back and quotes again.
 * - `submit` places the order the reviewed quote priced: the context's cart
 *   at the quote's revision (`expectedRevision`; else the context's current
 *   one). A context another request changed since is refused (409), never
 *   ordered; the buyer reviews a new quote. A context started for the order
 *   gets the request's cart first, never an order on an empty one.
 */
export async function runStorefrontContextCheckout(
  fetchApi: StorefrontContextFetch,
  current: StorefrontContextSession | null,
  step: StorefrontContextCheckoutStep,
  request: Record<string, unknown>,
  options: { headers?: Record<string, string>; expectedRevision?: number } = {},
): Promise<StorefrontContextCheckoutResult> {
  // One Headers merge: a caller's `content-type` beside the default would be sent twice ("a, a").
  const merged = new Headers({ "Content-Type": "application/json" });
  for (const [name, value] of Object.entries(options.headers ?? {})) merged.set(name, value);
  const baseHeaders = Object.fromEntries(merged.entries());
  const { state, input } = splitStorefrontCheckoutRequest(step, request);
  let session = current;
  let created = false;
  const run = async (active: StorefrontContextSession): Promise<Response> => {
    const headers = { ...baseHeaders, [STOREFRONT_CONTEXT_TOKEN_HEADER]: active.token };
    // A browser checks the cart it holds (`check`, nothing stored); its quote and order run on the context.
    const stepPath = `${CONTEXTS_PATH}/${active.contextId}/checkout/${step === "validate" ? "check" : step}`;
    if (step === "validate") {
      return fetchApi(stepPath, { method: "POST", headers, body: JSON.stringify({ ...input, ...state }) });
    }
    if (step === "submit") {
      // The buyer's consent, tracking ids and visit travel beside the order, never in it (an agent's submit has none).
      const { trackingSignals, visit, ...facts } = input;
      const submitHeaders = {
        ...headers,
        ...(trackingSignals ? { [STOREFRONT_TRACKING_SIGNALS_HEADER]: JSON.stringify(trackingSignals) } : {}),
        ...(typeof visit === "string" ? { [STOREFRONT_VISIT_HEADER]: visit } : {}),
      };
      let expectedRevision = options.expectedRevision;
      if (created) {
        // A new context holds no cart yet: the order's own goes in first (the reviewed quote's fingerprint fences the price).
        const synced = await fetchApi(`${CONTEXTS_PATH}/${active.contextId}/state`, { method: "PUT", headers, body: JSON.stringify(state) });
        if (!synced.ok) return synced;
        expectedRevision = await revisionOf(synced);
      } else if (expectedRevision === undefined) {
        const read = await fetchApi(`${CONTEXTS_PATH}/${active.contextId}`, { method: "GET", headers });
        if (!read.ok) return read;
        expectedRevision = await revisionOf(read);
      }
      return fetchApi(stepPath, { method: "POST", headers: submitHeaders, body: JSON.stringify({ ...facts, expectedRevision }) });
    }
    for (let attempt = 0; ; attempt += 1) {
      const synced = await fetchApi(`${CONTEXTS_PATH}/${active.contextId}/state`, {
        method: "PUT",
        headers,
        body: JSON.stringify(state),
      });
      // Two requests of this browser put their carts at once: the later one tries again.
      if (!synced.ok) {
        if (attempt < 2 && await refusedWith(synced, REVISION_CONFLICT_CODE)) continue;
        return synced;
      }
      const revision = await revisionOf(synced);
      const answer = await fetchApi(stepPath, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...input, expectedRevision: revision }),
      });
      // Another request of this browser moved the context between the two: put this cart back.
      if (attempt < 2 && await refusedWith(answer, REVISION_CONFLICT_CODE)) continue;
      return answer;
    }
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!session) {
      const started = await createContext(fetchApi, baseHeaders);
      if (started instanceof Response) return { response: started, session: current ?? { contextId: "", token: "" }, created: false };
      session = started;
      created = true;
    }
    const response = await run(session);
    // Only the context's own refusal starts a new one: any other (a sign-in the store asks for) is the buyer's to read.
    if (created || !(await refusedWith(response, STOREFRONT_CONTEXT_UNAVAILABLE_CODE))) {
      return { response, session, created };
    }
    session = null;
  }
  throw new Error("The storefront context could not be started.");
}
