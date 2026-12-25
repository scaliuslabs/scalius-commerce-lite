/**
 * The buyer's checkout through the real Worker, for the capacity budget and the write-scaling gate: a tax quote
 * (it fixes the price the commit must match) and the commit, over the seeded catalogue's single-SKU lines
 * (`lines` of them) or the given lines. A browser's checkout runs on its storefront context: the storefront's
 * own sequence (`runStorefrontContextCheckout`). A quote starts a browser (its context holds the quoted cart);
 * the commit at that quote orders that cart at the quote's revision, as the storefront does.
 */
import { expect } from "vitest";
import { runStorefrontContextCheckout, type StorefrontContextCheckoutStep, type StorefrontContextSession } from "@scalius/shared/storefront-context-checkout";

import { cartItems } from "./capacity-seed";
import { STORE, type CapacityStore } from "./capacity-store";

type CartLines = number | ReturnType<typeof cartItems>;
const linesOf = (lines: CartLines) => (typeof lines === "number" ? cartItems(lines) : lines);

export function jsonRequest(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** The browsers that took a quote (and the revision it priced), by the quote's fingerprint, for the commit at it. */
const browsers = new WeakMap<CapacityStore, Map<string, { session: StorefrontContextSession; revision: number }>>();

/** One step of a browser's checkout through the Worker, on the given browser's context or a new one. */
async function browserStep(
  store: CapacityStore,
  step: StorefrontContextCheckoutStep,
  request: Record<string, unknown>,
  headers: Record<string, string>,
  session: StorefrontContextSession | null = null,
  expectedRevision?: number,
) {
  const result = await runStorefrontContextCheckout(
    (path, init) => store.worker.fetch(new Request(`${STORE.api}${path}`, init)),
    session,
    step,
    request,
    { headers, ...(expectedRevision !== undefined ? { expectedRevision } : {}) },
  );
  const body = await result.response.json() as { data: Record<string, unknown> } & Record<string, unknown>;
  return { status: result.response.status, body, session: result.session };
}

/** A new browser's cart check: its context is started and the cart it holds checked (nothing is stored). */
export async function cartCheck(store: CapacityStore, request: Record<string, unknown>, headers: Record<string, string> = {}) {
  const { status, body } = await browserStep(store, "validate", request, headers);
  return { status, body: body as { data: Record<string, unknown> } };
}

export async function taxQuote(store: CapacityStore, lines: CartLines, headers: Record<string, string> = {}, discountCodes: string[] = []): Promise<{ quoteFingerprint: string }> {
  const { status, body, session } = await browserStep(store, "quote", {
    items: linesOf(lines).map(({ productId, variantId, quantity }) => ({ productId, variantId, quantity })),
    city: "city_1", zone: "zone_1", shippingMethodId: "m_std", discountCodes,
  }, headers);
  expect(status, JSON.stringify(body)).toBe(200);
  const quote = body.data as { quoteFingerprint: string; contextRevision: number };
  const taken = browsers.get(store) ?? new Map<string, { session: StorefrontContextSession; revision: number }>();
  taken.set(quote.quoteFingerprint, { session, revision: quote.contextRevision });
  browsers.set(store, taken);
  return quote;
}

/**
 * Commit the order a quote priced, from the browser that took the quote (its context holds the quoted
 * cart: `_lines` only says which cart that was); returns its id. A quote is placed once. Each buyer's
 * phone is new, numbered from the store's own orders, so a store rewound to a checkpoint numbers them alike.
 */
export async function placeOrder(store: CapacityStore, _lines: CartLines, quote: string, headers: Record<string, string> = {}): Promise<string> {
  const { orders } = store.sqlite.prepare("SELECT count(*) AS orders FROM orders").get() as { orders: number };
  const taken = browsers.get(store)?.get(quote);
  const { status, body } = await browserStep(store, "submit", {
    checkoutRequestId: `budget_${crypto.randomUUID()}`,
    expectedQuoteFingerprint: quote,
    customerName: "Budget Buyer",
    customerPhone: `+88017${String(10000000 + orders)}`,
    customerEmail: "buyer@shop.test",
    shippingAddress: "House 1, Road 2, Gulshan",
    notes: null,
    paymentMethod: "cod",
  }, headers, taken?.session ?? null, taken?.revision);
  expect(status, JSON.stringify(body)).toBe(201);
  return String(body.data.orderId);
}
