// What the store's server passes on about a page's event (POST /api/shop-events):
// the buyer's consent and first-party ids are read here, from the buyer's own
// request, never from the body, so an event of a buyer who said no goes
// nowhere whatever a script on the page posts.
import {
  CONSENT_COOKIE,
  consentRegimeFor,
  parseConsentCookieValue,
  readCookie,
  readTrackingSignalCookies,
  requestHasGpc,
  resolveConsent,
  signalsAllowedBy,
  type TrackingConsentSettings,
} from "@scalius/shared/tracking-consent";
import { presenceOfPath, type MarketMatrix } from "@scalius/shared/markets";
import { pageMarket } from "@/lib/market-selector";
import { isRecord } from "@/lib/is-record";
import type { ServerEvent } from "./meta-capi";

/** The API's body for a page's event, or null when nothing may be sent. */
export function relayedEvent(
  request: Request,
  posted: unknown,
  store: { markets?: MarketMatrix | null; consent?: Partial<TrackingConsentSettings> | null },
): Record<string, unknown> | null {
  if (!isRecord(posted) || typeof posted.eventSourceUrl !== "string" || !URL.canParse(posted.eventSourceUrl)) return null;
  const event = posted as unknown as ServerEvent;
  const cookies = request.headers.get("cookie");
  // The page's market decides what holds before the buyer chooses, as in the page's own head (Layout.astro).
  const presence = presenceOfPath(new URL(event.eventSourceUrl).pathname);
  const consent = resolveConsent({
    stored: parseConsentCookieValue(readCookie(cookies, CONSENT_COOKIE)),
    regime: consentRegimeFor(pageMarket(store.markets ?? { markets: [] }, presence)?.countries ?? [], store.consent),
    gpc: requestHasGpc(request.headers.get("sec-gpc")),
  });
  if (!consent.marketing) return null;
  const { fbp, fbc, ttp, ttclid } = signalsAllowedBy(consent, readTrackingSignalCookies(cookies));
  const userAgent = request.headers.get("user-agent")?.trim().slice(0, 512);
  return {
    eventId: event.eventId,
    eventName: event.eventName,
    eventSourceUrl: event.eventSourceUrl,
    ...(event.customData ? { customData: event.customData } : {}),
    userData: Object.fromEntries(Object.entries({
      fbp, fbc, ttp, ttclid,
      client_user_agent: userAgent,
      external_id: typeof event.customerId === "string" ? event.customerId.slice(0, 128) : null,
    }).filter(([, value]) => Boolean(value))),
    ...(consent.saleOfData ? {} : { limitedDataUse: true }),
  };
}
