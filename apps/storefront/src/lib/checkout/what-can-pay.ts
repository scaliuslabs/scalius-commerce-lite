// What can pay for a cart cash can't pay for (a key, a download, a gift card),
// said the same way on the cart, on the payment step and on the cart page's
// no-script refusal, and only what is certain: a pay-later method (the
// invoice, an app's) for a signed-in buyer it reaches, named as the store
// names it; on a store that takes only cash, a gift card while the store holds
// a live one (checkout configuration's `giftCardsLive`), else
// that it takes nothing else yet. A store with another way to pay that refuses
// this order (its amount limits) gets the page's neutral words. Browser-safe.
import { checkoutText } from "@/lib/checkout-text";
import { NO_PAYMENT_METHOD_REASONS, type NoPaymentMethodReason } from "@scalius/shared/checkout-payment";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";

export interface PayableGateway {
  id?: string;
  name?: string;
  flow?: string;
  paymentKind?: string;
}

/**
 * Every method the store takes, whatever this page's currency: an order is in
 * its delivery country's, and its quote names the ones that pay it. (A
 * configuration cached before the API answered them has the page's own.)
 */
export function storeMethods<T>(config: { gateways: T[]; storeGateways?: T[] }): T[] {
  return config.storeGateways ?? config.gateways;
}

const isCash = (gateway: PayableGateway) => gateway.paymentKind === "cash_on_delivery" || gateway.flow === "cod";

/**
 * The names of the lines cash can't pay for, once each: digital items and gift
 * cards (core's `cashPayable`), and every line at a store that takes no cash
 * at all but lets approved buyers pay later (`whatCanPayText` says how).
 */
export function cashUnpayableNames(
  items: ReadonlyArray<{ productName: string; fulfillmentType?: string | null }>,
  gateways: readonly PayableGateway[] = [],
): string[] {
  const all = payLaterMethod(gateways) !== null && !gateways.some(isCash);
  return [...new Set(items
    .filter((item) => all || item.fulfillmentType === "digital" || item.fulfillmentType === "gift_card")
    .map((item) => item.productName.trim())
    .filter(Boolean))];
}

/** The store's pay-later method that can pay for a key (a deferred method that is not cash), by its name. */
function payLaterMethod(gateways: readonly PayableGateway[]): PayableGateway | null {
  return gateways.find((gateway) => (gateway.flow === "deferred" || gateway.id === "net_terms")
    && gateway.paymentKind !== "cash_on_delivery") ?? null;
}

/** A listed way to pay that is neither cash nor a pay-later method (a card, a hosted gateway): it pays for anything it accepts. */
function listsGatewayBesidesCash(gateways: readonly PayableGateway[]): boolean {
  return gateways.some((gateway) => !isCash(gateway) && gateway.flow !== "deferred" && gateway.id !== "net_terms");
}

/**
 * Whether the cart offers its way to the gift card field when this buyer has
 * cash alone, or nothing, to pay with: a card is live, or the store lists a
 * gateway and so does not say (`giftCardsLive` is read only without one).
 */
export function giftCardMayPay(gateways: readonly PayableGateway[], giftCardsLive: boolean): boolean {
  return giftCardsLive || listsGatewayBesidesCash(gateways);
}

/**
 * The words for a cart whose lines `items` (already listed) cash can't pay
 * for and no method this buyer has can take: a guest may sign in with an
 * approved account to pay later; a signed-in buyer is told the pay-later
 * method isn't open to their account; on a store that takes only cash, a gift
 * card can pay while one is live, and otherwise the store takes nothing else
 * yet. Null where none of that is the reason (a gateway is listed and refuses
 * this order): the caller's neutral words.
 */
export function whatCanPayText(
  copy: Pick<CheckoutLanguageData, "cartOnlinePaymentRequiredText" | "cartPayLaterSignInText" | "cartPayLaterNotOpenText" | "paymentGiftCardOnlyText">,
  input: { items: string; gateways: readonly PayableGateway[]; signedIn: boolean; giftCardsLive: boolean },
): string | null {
  const later = payLaterMethod(input.gateways);
  if (later) {
    const method = later.name?.trim() || later.id || "";
    return checkoutText(input.signedIn ? copy.cartPayLaterNotOpenText : copy.cartPayLaterSignInText, { items: input.items, method });
  }
  if (listsGatewayBesidesCash(input.gateways)) return null;
  return checkoutText(input.giftCardsLive ? copy.paymentGiftCardOnlyText : copy.cartOnlinePaymentRequiredText, { items: input.items });
}

/** Whether the page's buyer is signed in (the layout's cookie flag; the server still decides). */
export function pageBuyerSignedIn(): boolean {
  return typeof document !== "undefined" && document.documentElement.hasAttribute("data-scalius-signed-in");
}

/** Why no method can pay an order, as the cart check and the quote say it (`noPaymentMethod`). */
export interface NoMethodFacts {
  reason: NoPaymentMethodReason;
  /** The smallest and largest payment a method takes, in the order's currency, when that is the reason. */
  atLeast: number | null;
  atMost: number | null;
}

/** The answer's reason, or null for none (or one this page does not know: the neutral words). */
export function readNoPaymentMethod(value: unknown): NoMethodFacts | null {
  const facts = value as Partial<NoMethodFacts> | null | undefined;
  const reason = NO_PAYMENT_METHOD_REASONS.find((known) => known === facts?.reason);
  const amount = (limit: unknown) => typeof limit === "number" && Number.isFinite(limit) ? limit : null;
  return reason ? { reason, atLeast: amount(facts?.atLeast), atMost: amount(facts?.atMost) } : null;
}
