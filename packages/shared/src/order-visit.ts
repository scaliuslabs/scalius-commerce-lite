// Where the buyer of a storefront order came from. The boot script keeps what
// the buyer's last link said in one cookie (lib/inline-boot-scripts.ts, only
// with the consent the banner asks for); the checkout sends it beside the
// order; this file is its one reader. Everything in it is the buyer's own
// text: it is capped here, shown as such, and never a report dimension. The
// report's dimension is `orderVisitSource`, from a closed list.

import type { KnownOrderSource } from "./order-source";

const CLICK_ID_SOURCES = {
  fbclid: "facebook",
  gclid: "google",
  gbraid: "google",
  wbraid: "google",
  msclkid: "bing",
  ttclid: "tiktok",
} as const satisfies Record<string, KnownOrderSource>;

export type VisitClickId = keyof typeof CLICK_ID_SOURCES;

/** What the buyer's link said (`order_visits.visit`). */
export interface OrderVisit {
  /** utm_source, utm_medium and utm_campaign, as written. */
  source?: string;
  medium?: string;
  campaign?: string;
  /** The host of the page that linked to the store. */
  referrer?: string;
  /** Which click id the link carried (never the id itself). */
  click?: VisitClickId;
}

/** The longest utm value or host kept, and the longest cookie read. */
const TEXT_MAX = 100;
const VISIT_MAX_LENGTH = 4_096;

/** Control, direction and lone surrogate characters: never kept (PostgreSQL refuses some, a screen misreads others). */
const UNSHOWN = /[\p{Cc}\p{Cs}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = Array.from(value.replace(UNSHOWN, " ").trim()).slice(0, TEXT_MAX).join("").trim();
  return clean || undefined;
}

function host(value: unknown): string | undefined {
  const name = typeof value === "string" ? value.trim().toLowerCase() : "";
  return name.length <= TEXT_MAX && /^[a-z0-9._-]+$/.test(name) ? name : undefined;
}

const isClickId = (value: unknown): value is VisitClickId => typeof value === "string" && Object.hasOwn(CLICK_ID_SOURCES, value);

function visitOf(value: Record<string, unknown>): OrderVisit | null {
  const source = text(value.source);
  const medium = text(value.medium);
  const campaign = text(value.campaign);
  const referrer = host(value.referrer);
  const visit: OrderVisit = {
    ...(source ? { source } : {}),
    ...(medium ? { medium } : {}),
    ...(campaign ? { campaign } : {}),
    ...(referrer ? { referrer } : {}),
    ...(isClickId(value.click) ? { click: value.click } : {}),
  };
  return Object.keys(visit).length > 0 ? visit : null;
}

/**
 * The visit cookie as the checkout sends it (percent-encoded): either a bare
 * referrer host, or `[utm_source, utm_medium, utm_campaign, click id name,
 * referrer host]`. Anything else is null; it never refuses an order.
 */
export function readOrderVisit(encoded: string | null | undefined): OrderVisit | null {
  if (!encoded || encoded.length > VISIT_MAX_LENGTH) return null;
  try {
    const value = decodeURIComponent(encoded);
    if (!value.startsWith("[")) return visitOf({ referrer: value });
    const parts: unknown = JSON.parse(value);
    if (!Array.isArray(parts)) return null;
    const [source, medium, campaign, click, referrer] = parts as unknown[];
    return visitOf({ source, medium, campaign, click, referrer });
  } catch {
    return null;
  }
}

/** An order's stored visit (`order_visits.visit`), read with the same caps. */
export function parseStoredOrderVisit(stored: string | null | undefined): OrderVisit | null {
  if (!stored) return null;
  try {
    const value: unknown = JSON.parse(stored);
    return value && typeof value === "object" ? visitOf(value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// The names a utm_source or a referrer host goes by. A host is compared
// whole (without `www.`), so a sign-in or payment page of the same company
// (accounts.google.com) is no source, and neither is the store's own host.
const NAMES: ReadonlyMap<string, KnownOrderSource> = new Map(
  ([
    ["facebook", "facebook fb meta an facebook.com m.facebook.com l.facebook.com lm.facebook.com web.facebook.com com.facebook.katana com.facebook.lite"],
    ["instagram", "instagram ig instagram.com l.instagram.com com.instagram.android"],
    ["messenger", "messenger msg messenger.com l.messenger.com com.facebook.orca"],
    ["whatsapp", "whatsapp wa wa.me whatsapp.com api.whatsapp.com web.whatsapp.com l.wl.co com.whatsapp com.whatsapp.w4b"],
    ["google", "google adwords googleads google_ads google-ads com.google.android.googlequicksearchbox"],
    ["youtube", "youtube yt youtube.com m.youtube.com youtu.be com.google.android.youtube"],
    ["tiktok", "tiktok tiktok.com m.tiktok.com com.zhiliaoapp.musically com.ss.android.ugc.trill"],
    ["bing", "bing microsoft msads bing.com"],
    ["x", "x twitter x.com twitter.com t.co com.twitter.android"],
    ["linkedin", "linkedin linkedin.com lnkd.in com.linkedin.android"],
    ["pinterest", "pinterest pinterest.com pin.it"],
    ["telegram", "telegram t.me org.telegram.messenger"],
    ["email", "email newsletter"],
  ] as const).flatMap(([source, names]) => names.split(" ").map((name) => [name, source] as const)),
);

/** Google's search hosts in every country (google.com, google.com.bd, google.de). */
const GOOGLE_HOST = /^google\.(?:com|[a-z]{2}|com?\.[a-z]{2})$/;

function named(value: string | undefined): KnownOrderSource | null {
  const name = value?.toLowerCase().replace(/^www\./, "");
  if (!name) return null;
  return NAMES.get(name) ?? (GOOGLE_HOST.test(name) ? "google" : null);
}

/** Meta's apps: `fbclid` comes with links from all of them. */
const META_SOURCES: ReadonlySet<KnownOrderSource> = new Set(["instagram", "messenger", "whatsapp"]);

/**
 * The order's source from a visit: the click id, then utm_source (an unknown
 * one is `other`), then the referrer's host; null when nothing is known.
 * Meta's click id yields to a named Meta app, which it does not tell apart.
 */
export function orderVisitSource(visit: OrderVisit): KnownOrderSource | null {
  const utm = visit.source ? named(visit.source) : null;
  const referrer = named(visit.referrer);
  if (visit.click === "fbclid") {
    return [utm, referrer].find((source) => source !== null && META_SOURCES.has(source)) ?? "facebook";
  }
  if (visit.click) return CLICK_ID_SOURCES[visit.click];
  if (visit.source) return utm ?? "other";
  return referrer;
}

/** Whether the visit says it came from an ad. Meta's `fbclid` does not: unpaid posts carry it too. */
export const isAdVisit = (visit: OrderVisit): boolean => visit.click !== undefined && visit.click !== "fbclid";
