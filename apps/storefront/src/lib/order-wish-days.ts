/**
 * The days a buyer can ask for instead of the one planned (components/order/OrderWishes.astro): six in a row, from the
 * first the parcel can come, which is the promise's first day, or tomorrow when that has passed or none was promised.
 * Each is one press of the wish's form, with a script or without. The page draws the six buttons; the account's order
 * page writes the order's own days into them once it has read it.
 */
import { commerceCalendarDateKey, shiftCommerceCalendarDateKey } from "@scalius/shared/commerce-time";
import type { DeliveryPromise } from "@scalius/shared/delivery-promise";
import { dateTimeFormatter, numberLocale } from "@scalius/shared/locale-format";
import { shopCopy } from "@/lib/storefront-shop-copy";
import { pageLanguage, storeRegion, storeTimeZone } from "@/lib/store-time-zone";

const DAYS = 6;

export function wishDays(promise: DeliveryPromise | null | undefined, at: Date | number = Date.now()): string[] {
  const tomorrow = shiftCommerceCalendarDateKey(commerceCalendarDateKey(storeTimeZone(), at), 1);
  const first = promise && promise.from > tomorrow ? promise.from : tomorrow;
  return Array.from({ length: DAYS }, (_, index) => shiftCommerceCalendarDateKey(first, index));
}

/** A day's button: the message it sends, what the page answers, and its label. */
export interface WishDay { message: string; answer: string; label: string }

export function wishDayChoices(promise: DeliveryPromise | null | undefined, at?: Date | number): WishDay[] {
  const words = shopCopy(pageLanguage()).receipt;
  const locale = numberLocale(pageLanguage(), storeRegion());
  const short = dateTimeFormatter(locale, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  const long = dateTimeFormatter(locale, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  return wishDays(promise, at).map((key) => {
    const day = new Date(`${key}T00:00:00Z`);
    const named = long.format(day);
    return { message: words.bringItOn(named), answer: words.askedFor(named), label: short.format(day) };
  });
}

/** The order's own days in the buttons the page drew before it knew the order. */
export function writeWishDays(root: ParentNode, promise: DeliveryPromise | null | undefined, at?: Date | number): void {
  const choices = wishDayChoices(promise, at);
  root.querySelectorAll<HTMLButtonElement>("[data-wish-days] button").forEach((button, index) => {
    const day = choices[index]!;
    button.value = day.message;
    button.dataset.wishAnswer = day.answer;
    button.textContent = day.label;
  });
}
