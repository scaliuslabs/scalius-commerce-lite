// When an order arrives: the days a merchant gives a delivery method ("1 to 2
// days"), the dates they make for an order placed on a given day in the store's
// time zone, and the words for those dates. Every surface that names a delivery
// day (the product page, the cart and checkout, the receipt, the order pages,
// the order messages) says it with `deliveryPromiseText()`. Pure, browser-safe.
//
// - Days are calendar days after the day of the order, packing included. A store
//   has no calendar of closed days, so working days could not be counted honestly;
//   the merchant counts them in, as they do in "1–2 days".
// - There is no cut-off hour either: the day is the store's own day of the order.
// - No days: no promise, and nothing is said.
import { commerceCalendarDateKey, shiftCommerceCalendarDateKey } from "./commerce-time";
import { baseLanguage, dateTimeFormatter, numberLocale } from "./locale-format";

/** The most days a method may take (made to order included). */
export const MAX_DELIVERY_DAYS = 365;

/** Calendar days after the day of the order: `to` at the latest, `from` at the earliest (null: not said). */
export interface DeliveryDays {
  from: number | null;
  to: number;
}

/** The same as dates (`YYYY-MM-DD`, days of the store's calendar). */
export interface DeliveryPromise {
  from: string | null;
  by: string;
}

/** The days of a method's two stored numbers; null when it promises nothing. */
export function deliveryDaysOf(from: number | null | undefined, to: number | null | undefined): DeliveryDays | null {
  return typeof to === "number" ? { from: from ?? null, to } : null;
}

export function deliveryPromise(days: DeliveryDays | null | undefined, order: { at: Date | number; timeZone: string }): DeliveryPromise | null {
  if (!days) return null;
  const today = commerceCalendarDateKey(order.timeZone, order.at);
  return {
    from: days.from === null || days.from >= days.to ? null : shiftCommerceCalendarDateKey(today, days.from),
    by: shiftCommerceCalendarDateKey(today, days.to),
  };
}

/** What holds for every one of several promises: the earliest start to the latest end; null when one of them promises nothing. */
export function widestDeliveryPromise(promises: ReadonlyArray<DeliveryPromise | null | undefined>): DeliveryPromise | null {
  const given = promises.filter((promise): promise is DeliveryPromise => Boolean(promise));
  if (given.length === 0 || given.length < promises.length) return null;
  const by = given.map((promise) => promise.by).sort().at(-1)!;
  // One of them says no earliest day: the first day anything can arrive is not known.
  const from = given.some((promise) => promise.from === null) ? null : given.map((promise) => promise.from!).sort()[0]!;
  return { from, by };
}

// ── The promise an order keeps ────────────────────────────────────────

/** As `orders.expected_delivery` stores it: an ISO 8601 date, or an interval of two (`2027-01-02/2027-01-04`). */
export function storeDeliveryPromise(promise: DeliveryPromise | null | undefined): string | null {
  return promise ? [promise.from, promise.by].filter(Boolean).join("/") : null;
}

const STORED_PROMISE = /^(?:(\d{4}-\d{2}-\d{2})\/)?(\d{4}-\d{2}-\d{2})$/;

export function readDeliveryPromise(stored: string | null | undefined): DeliveryPromise | null {
  const match = STORED_PROMISE.exec(stored ?? "");
  return match ? { from: match[1] ?? null, by: match[2]! } : null;
}

// ── Its words ─────────────────────────────────────────────────────────

const DAY = { day: "numeric", month: "long", timeZone: "UTC" } as const;
const instant = (day: string) => new Date(`${day}T00:00:00Z`);

/** "জানুয়ারি" as "জানুয়ারির", "এপ্রিল" as "এপ্রিলের": what comes before "মধ্যে". */
const banglaOf = (date: string) => `${date}${/[িীে]$/.test(date) ? "র" : /ই$/.test(date) ? "য়ের" : "ের"}`;

/**
 * "by 2 January", "2 to 4 January", "30 December to 2 January"; in Bangla
 * "২ জানুয়ারির মধ্যে", "২ থেকে ৪ জানুয়ারি". The day and month stand as the
 * reader's country writes them ("January 2" in the United States). Another
 * language's range is its own (CLDR); its "by" is English, as every word of
 * the store is that has no translation.
 */
export function deliveryPromiseText(
  promise: DeliveryPromise,
  reader: { language: string; region: string | null | undefined },
  /** It starts a line of its own: "By 2 January". */
  { startsLine = false }: { startsLine?: boolean } = {},
): string {
  const language = baseLanguage(reader.language);
  const format = dateTimeFormatter(numberLocale(reader.language, reader.region), DAY);
  const by = format.format(instant(promise.by));
  if (promise.from === null) return language === "bn" ? `${banglaOf(by)} মধ্যে` : `${startsLine ? "By" : "by"} ${by}`;
  if (language !== "en" && language !== "bn") return format.formatRange(instant(promise.from), instant(promise.by));
  const to = language === "bn" ? "থেকে" : "to";
  if (promise.from.slice(0, 7) !== promise.by.slice(0, 7)) return `${format.format(instant(promise.from))} ${to} ${by}`;
  const first = format.formatToParts(instant(promise.from)).find((part) => part.type === "day")!.value;
  return format.formatToParts(instant(promise.by)).map((part) => part.type === "day" ? `${first} ${to} ${part.value}` : part.value).join("");
}

/**
 * A method's line under its name: the day, then the merchant's note. A note
 * that says nothing but how long it takes ("Delivery in 1–2 days") is left out
 * beside the day.
 */
export function deliveryNoteText(
  note: string | null | undefined,
  promise: DeliveryPromise | null | undefined,
  reader: { language: string; region: string | null | undefined },
): string {
  const text = note?.trim() ?? "";
  if (!promise) return text;
  const only = readDeliveryDuration(text);
  const rest = only && !/[\p{L}\p{N}]/u.test(text.replace(only.text, "").replace(/\b(?:delivery|delivered|arrives|takes|in|within)\b|ডেলিভারি|মধ্যে|এর/giu, "")) ? "" : text;
  return [deliveryPromiseText(promise, reader, { startsLine: true }), rest].filter(Boolean).join(" · ");
}

// ── A merchant's own words for it ─────────────────────────────────────

const DURATION =
  /([0-9০-৯]+)(?:\s*(?:[-–—]|to|থেকে)\s*([0-9০-৯]+))?\s*((?:business|working)\s+)?(days?|hours?|কার্যদিবস|দিন|ঘণ্টা)/iu;

const latinNumber = (digits: string) => Number(digits.replace(/[০-৯]/g, (digit) => String(digit.codePointAt(0)! - 0x09e6)));

/** "2-3 days", "24 hours", "৩-৫ কার্যদিবস": the duration a text names, as written and as numbers; null without one. */
export function readDeliveryDuration(text: string): {
  text: string; from: number; to: number; unit: "day" | "hour"; workingDays: boolean; english: boolean;
} | null {
  const match = DURATION.exec(text);
  if (!match) return null;
  const [written, first, second, working, unit] = match;
  const from = latinNumber(first!);
  return {
    text: written,
    from,
    to: second === undefined ? from : latinNumber(second),
    unit: /^(?:hour|ঘণ্টা)/i.test(unit!) ? "hour" : "day",
    workingDays: Boolean(working) || unit === "কার্যদিবস",
    english: /^[a-z]/i.test(unit!),
  };
}

/** The days a note seems to promise, for the merchant to confirm. Working days are no number of calendar days: none. */
export function suggestDeliveryDays(note: string): DeliveryDays | null {
  const said = readDeliveryDuration(note);
  if (!said || said.workingDays) return null;
  const days = (value: number) => said.unit === "hour" ? Math.ceil(value / 24) : value;
  const [from, to] = [days(said.from), days(said.to)];
  return from <= to && to <= MAX_DELIVERY_DAYS ? { from: from === to ? null : from, to } : null;
}
