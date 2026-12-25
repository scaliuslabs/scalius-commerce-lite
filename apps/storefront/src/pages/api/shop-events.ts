// POST /api/shop-events: a page's event on its way to the ad platforms from
// the store's server (Meta Conversions API, TikTok Events API). The browser
// posts to its own store, so the buyer's cookie choice travels with it and is
// checked here; the API takes these events from the storefront alone. Best
// effort: every accepted call answers 204, sent on or not.
import type { APIRoute } from "astro";
import { isCrossOriginSubmission } from "@scalius/shared/request-origin-guard";
import { getLayoutData } from "@/lib/api/storefront";
import { apiFetch } from "@/lib/api/transport";
import { readBoundedJson } from "@/lib/bounded-body";
import { buyerIpHeaders } from "@/lib/order-lookup-api";
import { relayedEvent } from "@/lib/tracking/relayed-event";

export const prerender = false;

const MAX_BODY_BYTES = 32 * 1024;
const answer = (status: number) => new Response(null, { status, headers: { "Cache-Control": "private, no-store" } });

export const POST: APIRoute = async ({ request }) => {
  if (isCrossOriginSubmission(request) || request.headers.get("Sec-Fetch-Site") === "cross-site") return answer(403);
  const body = await readBoundedJson(request, MAX_BODY_BYTES);
  if (!body.ok) return answer(body.reason === "too_large" ? 413 : 400);
  try {
    const layout = await getLayoutData();
    // Without the store's own consent rule nothing is known to be allowed.
    const event = layout && relayedEvent(request, body.value, {
      markets: layout.markets,
      consent: { otherRegions: layout.tracking?.consentOtherRegions },
    });
    if (event) {
      const response = await apiFetch("/meta/events", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...buyerIpHeaders(request) },
        body: JSON.stringify(event),
        cache: "no-store",
      }, { retries: 0, timeout: 2_500, auth: true });
      await response.body?.cancel();
    }
  } catch (error) {
    console.error("[shop-events] not sent on:", error instanceof Error ? error.name : typeof error);
  }
  return answer(204);
};
