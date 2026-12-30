// When an order arrives, in the page's language, country and digits. The dates
// come from the API: today's for a delivery option, the order's own for a
// placed one. The words are the platform's one function
// (`@scalius/shared/delivery-promise`).
import { deliveryNoteText, deliveryPromiseText, type DeliveryPromise } from "@scalius/shared/delivery-promise";
import { pageLanguage, storeRegion } from "./store-time-zone";

const reader = () => ({ language: pageLanguage(), region: storeRegion() });

/** "By 2 January" (or "by 2 January" inside a line); nothing without a promise. */
export function deliveryDayText(promise: DeliveryPromise | null | undefined, startsLine = true): string {
  return promise ? deliveryPromiseText(promise, reader(), { startsLine }) : "";
}

/** The line under a delivery option's or a placed order's method: its day, then the merchant's note. */
export function deliveryMethodNote(method: { description?: string | null; expectedDelivery?: DeliveryPromise | null }): string {
  return deliveryNoteText(method.description, method.expectedDelivery, reader());
}
