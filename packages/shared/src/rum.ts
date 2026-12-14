// Real-user performance measurement: the words the storefront beacon
// (apps/storefront/src/scripts/rum-beacon.ts) and its endpoint
// (apps/storefront/src/pages/api/rum.ts, rum-report.ts) share. No zod here:
// the beacon is browser code under the storefront first-paint budget.
import { STOREFRONT_ROUTE_SEGMENTS } from "./storefront-route-segments";

export const RUM_ENDPOINT = "/api/rum";

/** The share of page views that report (decided once per view in the browser, so the endpoint's cost stays flat). */
export const RUM_SAMPLE_RATE = 0.1;

export const RUM_PAGE_TYPES = ["home", "category", "product", "search", "cart", "checkout", "content", "other"] as const;
export type RumPageType = (typeof RUM_PAGE_TYPES)[number];

export const RUM_DEVICES = ["phone", "tablet", "desktop"] as const;
export type RumDevice = (typeof RUM_DEVICES)[number];

export const RUM_CONNECTIONS = ["slow-2g", "2g", "3g", "4g", "unknown"] as const;
export type RumConnection = (typeof RUM_CONNECTIONS)[number];

/** What one page view reports: numbers and three small words, never a URL, id or buyer value. */
export interface RumReport {
  page: RumPageType;
  device: RumDevice;
  connection: RumConnection;
  /** Largest Contentful Paint, whole milliseconds. */
  lcp?: number;
  /** Interaction to Next Paint, whole milliseconds. */
  inp?: number;
  /** Cumulative Layout Shift (unitless, four decimals). */
  cls?: number;
}

/**
 * The page type of a path (the market prefix already removed). Only the route
 * decides it: a catalogue slug or any other segment never reaches the report.
 * A CMS page lives at `/<slug>` (STOREFRONT_ROUTE_SEGMENTS holds every other
 * single-segment route), so an unlisted single segment is content.
 */
export function rumPageType(pathname: string): RumPageType {
  const segments = pathname.split("/").filter(Boolean);
  const [root] = segments;
  if (!root) return "home";
  switch (root) {
    case "products":
      return "product";
    case "categories":
    case "collections":
    case "brands":
      return "category";
    case "search":
      return "search";
    case "cart":
      return "cart";
    case "checkout":
    case "buy":
      return "checkout";
    case "pages":
    case "blog":
      return "content";
    default:
      return segments.length === 1 && !STOREFRONT_ROUTE_SEGMENTS.has(root) ? "content" : "other";
  }
}

/** The viewport bucket: phone under 768 CSS pixels, tablet under 1024, desktop above. */
export function rumDevice(viewportWidth: number): RumDevice {
  return viewportWidth < 768 ? "phone" : viewportWidth < 1024 ? "tablet" : "desktop";
}

/** `navigator.connection.effectiveType` where the browser has it (Chromium), else `unknown`. */
export function rumConnection(value: unknown): RumConnection {
  return (RUM_CONNECTIONS as readonly unknown[]).includes(value) ? (value as RumConnection) : "unknown";
}
