// A page's event for the store's server, which sends it to Meta and TikTok
// under the pixels' event id. It goes to the store's own address
// (pages/api/shop-events.ts): the server reads the buyer's consent and ids
// from the request itself, so none of them is in the body.
import { trackingPageUrl } from "@scalius/shared/tracking-url";
import { marketingAllowed } from "./consent";

export interface ServerEvent {
  eventId: string;
  /** No purchase: the server reports a sale itself, from the order. */
  eventName:
    | "ViewContent"
    | "Search"
    | "AddToCart"
    | "InitiateCheckout"
    | "AddPaymentInfo"
    | "Lead"
    | "CompleteRegistration";
  /** The page's origin, path and campaign parameters only (the API projects it again). */
  eventSourceUrl: string;
  /** A new account's id; it reaches the platforms hashed. */
  customerId?: string;
  customData?: {
    value?: number;
    currency?: string;
    content_ids?: string[];
    contents?: Array<{ id: string; quantity: number; item_price?: number }>;
    content_type?: "product" | "product_group";
    content_name?: string;
    content_category?: string;
    num_items?: number;
    order_id?: string;
    search_string?: string;
  };
}

/** Best effort: a failure, a blocked call or the page going away stays silent. */
export async function sendServerEvent(event: Omit<ServerEvent, "eventSourceUrl">): Promise<void> {
  if (typeof window === "undefined" || window.__META_CAPI_BROWSER_EVENTS_ENABLED__ !== true || !marketingAllowed()) return;
  const body: ServerEvent = { ...event, eventSourceUrl: trackingPageUrl(window.location.href) ?? `${window.location.origin}/` };
  try {
    const response = await fetch("/api/shop-events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      keepalive: true,
      signal: AbortSignal.timeout(2_500),
    });
    await response.body?.cancel();
  } catch {
    // The server's circuit owns the platforms' failures.
  }
}
