// A placed order's day, in the account's words: apart from delivery-promise.ts, which the cart and the payment step
// load, so that neither carries the account's whole word list for it.
import { accountCopy } from "@/lib/account-copy";
import { deliveryPromiseText, type DeliveryPromise } from "@scalius/shared/delivery-promise";
import { pageLanguage, storeRegion } from "./store-time-zone";

/**
 * "Expected delivery: 2 to 4 January" for an order still on its way: nothing
 * once it arrived or was closed, nor for a pickup or an order that ships nothing.
 */
export function expectedDeliveryLine(
  order: { expectedDelivery?: DeliveryPromise | null; requiresShipping?: boolean | null },
  progress?: { outcome?: unknown; steps: ReadonlyArray<{ key: string; done: boolean }> } | null,
): string {
  if (!order.expectedDelivery || order.requiresShipping === false || progress?.outcome || progress?.steps.some((step) => step.key === "delivered" && step.done)) return "";
  return accountCopy().order.expectedDelivery(deliveryPromiseText(order.expectedDelivery, { language: pageLanguage(), region: storeRegion() }));
}
