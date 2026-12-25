// What the cart page says when no payment method can take the order, in
// English and Bangla, keyed by the page's language like cart-line-copy.ts.
// The buyer is on the cart already: the words say what to change here, never
// "return to your cart" (the checkout's own wording, for the payment step).
// `storeCantTakePaymentText` is said on both: nothing the buyer changes helps.
import { isPayLaterMethod, openPaymentMethods } from "@scalius/shared/open-payment";
import { storefrontLanguage } from "./storefront-language";
import { pageLanguage } from "./store-time-zone";

export interface CartPaymentCopy {
  /** Cash on delivery is the store's only way to pay and does not serve the delivery country. */
  codCountry: (country: string) => string;
  /** No payment method can take the order, for another reason. */
  noPaymentMethods: string;
  /** The store has no method an ordinary buyer can use. */
  storeCantTakePayment: string;
  /** Added for a guest where the store lets approved customers pay later. */
  payLaterSignIn: (method: string) => string;
}

const EN: CartPaymentCopy = {
  codCountry: (country) => `Cash on delivery isn't available for ${country}. Choose another delivery address.`,
  noPaymentMethods: "No payment method can take this order. Change the items or the delivery address.",
  storeCantTakePayment: "This store can't take payments yet. Contact the store to order.",
  payLaterSignIn: (method) => `If the store approved your account for ${method}, sign in first.`,
};

const BN: CartPaymentCopy = {
  codCountry: (country) => `${country}-এ ক্যাশ অন ডেলিভারি নেই। অন্য ডেলিভারি ঠিকানা বেছে নিন।`,
  noPaymentMethods: "কোনো পেমেন্ট পদ্ধতিতে এই অর্ডারটি নেওয়া যাচ্ছে না। পণ্য বা ডেলিভারি ঠিকানা বদলান।",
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
