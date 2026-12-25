// What the cart page says when no payment method can take the order, in
// English and Bangla, keyed by the page's language like cart-line-copy.ts.
// The buyer is on the cart already: the words say what to change here, never
// "return to your cart" (the checkout's own wording, for the payment step).
// `storeCantTakePaymentText` is said on both: nothing the buyer changes helps.
import { NO_PAYMENT_METHOD_REASONS, type NoPaymentMethodReason } from "@scalius/shared/checkout-payment";
import { formatMoney } from "./currency";
import { isPayLaterMethod, openPaymentMethods } from "@scalius/shared/open-payment";
import { storefrontLanguage } from "./storefront-language";
import { pageLanguage } from "./store-time-zone";

export interface CartPaymentCopy {
  /** Cash on delivery is the store's only way to pay and does not serve the delivery country. */
  codCountry: (country: string) => string;
  /** No payment method can take the order, for another reason. */
  noPaymentMethods: string;
  /** The order's currency (its delivery country's market) is one no method charges. */
  noMethodForCurrency: (currency: string) => string;
  /** The order is below, or above, what every method charges. */
  tooSmallToPay: (least: string) => string;
  tooLargeToPay: (most: string) => string;
  /** The store has no method an ordinary buyer can use. */
  storeCantTakePayment: string;
  /** Added for a guest where the store lets approved customers pay later. */
  payLaterSignIn: (method: string) => string;
}

const EN: CartPaymentCopy = {
  codCountry: (country) => `Cash on delivery isn't available for ${country}. Choose another delivery address.`,
  noPaymentMethods: "No payment method can take this order. Change the items or the delivery address.",
  noMethodForCurrency: (currency) => `This store takes no payment in ${currency}. Choose a delivery address in another country, or contact the store.`,
  tooSmallToPay: (least) => `The smallest payment this store can take is ${least}. Add more to your order.`,
  tooLargeToPay: (most) => `The largest payment this store can take is ${most}. Order less at a time, or contact the store.`,
  storeCantTakePayment: "This store can't take payments yet. Contact the store to order.",
  payLaterSignIn: (method) => `If the store approved your account for ${method}, sign in first.`,
};

const BN: CartPaymentCopy = {
  codCountry: (country) => `${country}-এ ক্যাশ অন ডেলিভারি নেই। অন্য ডেলিভারি ঠিকানা বেছে নিন।`,
  noPaymentMethods: "কোনো পেমেন্ট পদ্ধতিতে এই অর্ডারটি নেওয়া যাচ্ছে না। পণ্য বা ডেলিভারি ঠিকানা বদলান।",
  noMethodForCurrency: (currency) => `এই স্টোর ${currency}-এ পেমেন্ট নেয় না। অন্য দেশের ডেলিভারি ঠিকানা বেছে নিন, অথবা স্টোরের সাথে যোগাযোগ করুন।`,
  tooSmallToPay: (least) => `এই স্টোর কমপক্ষে ${least} পেমেন্ট নিতে পারে। অর্ডারে আরও পণ্য যোগ করুন।`,
  tooLargeToPay: (most) => `এই স্টোর একবারে সর্বোচ্চ ${most} পেমেন্ট নিতে পারে। একবারে কম অর্ডার করুন, অথবা স্টোরের সাথে যোগাযোগ করুন।`,
  storeCantTakePayment: "এই স্টোর এখনো পেমেন্ট নিতে পারছে না। অর্ডার করতে স্টোরের সাথে যোগাযোগ করুন।",
  payLaterSignIn: (method) => `স্টোর আপনার অ্যাকাউন্টে ${method} অনুমোদন করে থাকলে আগে সাইন ইন করুন।`,
};

export function cartPaymentCopy(language: string = pageLanguage()): CartPaymentCopy {
  return storefrontLanguage(language) === "bn" ? BN : EN;
}

/** The words where the store lists methods but none an ordinary buyer can use (`openPaymentMethods`), else null. */
export function storeCantTakePaymentText(
  gateways: ReadonlyArray<{ id?: string; name?: string; flow?: string }>,
  signedIn: boolean,
  language?: string,
): string | null {
  if (gateways.length === 0 || openPaymentMethods(gateways).length > 0) return null;
  const words = cartPaymentCopy(language);
  const later = signedIn ? undefined : gateways.find(isPayLaterMethod);
  return [words.storeCantTakePayment, ...(later ? [words.payLaterSignIn(later.name?.trim() || later.id || "")] : [])].join(" ");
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

/** "British Pound (GBP)": a currency by its name in the page's language. */
function currencyName(code: string, language: string): string {
  try {
    const name = new Intl.DisplayNames([language, "en"], { type: "currency" }).of(code);
    return name && name !== code ? `${name} (${code})` : code;
  } catch {
    return code;
  }
}

/** What to do where the order's currency or amount is why nothing can pay; null for every other reason. */
export function noMethodText(
  none: NoMethodFacts | null,
  order: { currency: string; amount?: number },
  language: string = pageLanguage(),
): string | null {
  const words = cartPaymentCopy(language);
  if (none?.reason === "currency") return words.noMethodForCurrency(currencyName(order.currency, language || "en"));
  if (none?.reason !== "amount" || order.amount === undefined) return null;
  const money = (amount: number) => formatMoney(amount, { code: order.currency });
  if (none.atLeast !== null && order.amount < none.atLeast) return words.tooSmallToPay(money(none.atLeast));
  return none.atMost !== null && order.amount > none.atMost ? words.tooLargeToPay(money(none.atMost)) : null;
}
