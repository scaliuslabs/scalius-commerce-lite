// The payment page's own words (`/pay`), in English and Bangla, by the
// page's language. Amounts arrive formatted in the page's digits. What it
// shares with the receipt (totals, items) is the checkout language's.
import type { CashDuePlace } from "@scalius/shared/order-payment-methods";
import { storefrontLanguage, type StorefrontLanguage } from "./storefront-language";

export interface PayCopy {
  title: string;
  greeting: (name: string) => string;
  dueNow: string;
  dueDeposit: string;
  dueRest: string;
  pay: (amount: string) => string;
  /** The rest of an order paid in part: on its receipt and its account page. */
  payRest: (amount: string) => string;
  /** On the receipt of an order paid in part, in place of "your payment is confirmed". */
  partReceived: (paid: string, rest: string) => string;
  /** The same where the rest is paid in cash, by where. */
  partReceivedCash: Record<CashDuePlace, (paid: string, rest: string) => string>;
  /** On a cash order's own page: paying now is a choice. */
  payInstead: (amount: string) => string;
  payInsteadNote: string;
  methods: string;
  deliveryTo: string;
  phone: string;
  /** Beside a sum paid in cash later: paying here is a choice, not a second charge. */
  cashNote: Record<CashDuePlace, string>;
  leaving: (provider: string) => string;
  leavingLink: string;
  notice: Record<PayNotice, string>;
  state: Record<PayMessage, { title: string; body: string }>;
  tryAgain: string;
  /** An unpaid checkout's way back to the cart, and what it does. */
  startOver: string;
  startOverHelp: string;
  startOverHelpCash: string;
  /** A checkout that ended unpaid, to its buyer who comes back to it. */
  endedTitle: (number: string) => string;
  endedMoney: Record<"none" | "returned" | "open", string>;
  endedNext: string;
  openCart: string;
  latestOrder: string;
  trackOrder: string;
  viewOrder: string;
  shop: string;
}

/** A line above the payment form. */
export type PayNotice = "failed" | "received" | "unconfirmed" | "start_failed" | "amount_changed" | "card_script";
/** A page with no form: what happened and what to do next. */
export type PayMessage = "paid" | "held" | "checking" | "expired" | "off" | "unknown" | "closed" | "no_online_method" | "checkout_expired" | "attempts" | "busy" | "method_unavailable" | "method_not_accepted" | "unavailable";

const COPY: Record<StorefrontLanguage, PayCopy> = {
  en: {
    title: "Pay for your order",
    greeting: (name) => `Hello ${name},`,
    dueNow: "Amount to pay",
    dueDeposit: "Deposit to pay now",
    dueRest: "Left to pay",
    pay: (amount) => `Pay ${amount}`,
    payRest: (amount) => `Pay the remaining ${amount}`,
    partReceived: (paid, rest) => `We received ${paid}. ${rest} is left to pay.`,
    partReceivedCash: {
      on_delivery: (paid, rest) => `We received ${paid}. ${rest} in cash when it arrives.`,
      at_pickup: (paid, rest) => `We received ${paid}. ${rest} in cash when you collect it.`,
      at_service: (paid, rest) => `We received ${paid}. ${rest} in cash when the service is done.`,
    },
    payInstead: (amount) => `Pay ${amount} online instead`,
    payInsteadNote: "This is paid in cash. Paying it online now is optional.",
    methods: "Pay with",
    deliveryTo: "Delivery to",
    phone: "Phone",
    cashNote: {
      on_delivery: "This is paid in cash when it arrives. Pay it here instead and nothing is left to pay then.",
      at_pickup: "This is paid in cash when you collect it. Pay it here instead and nothing is left to pay then.",
      at_service: "This is paid in cash when the service is done. Pay it here instead and nothing is left to pay then.",
    },
    leaving: (provider) => `Opening ${provider}…`,
    leavingLink: "Continue to payment",
    notice: {
      failed: "The payment did not go through. You can try again.",
      received: "We received your payment. The rest can be paid here too.",
      unconfirmed: "We have not received this payment yet. If money left your account, do not pay again: ask the store first.",
      start_failed: "The payment could not start. Try again, or choose another way to pay.",
      amount_changed: "The store changed this order while the page was open, and nothing was charged. Check the new amount, then pay.",
      card_script: "Paying by card here needs JavaScript. Turn it on, or choose another way to pay.",
    },
    state: {
      paid: { title: "This order is paid", body: "Thank you. There is nothing left to pay." },
      held: { title: "Your card is authorized", body: "Nothing was charged yet, and there is nothing more to do. The store will confirm the payment." },
      checking: { title: "Checking your payment", body: "This takes a few seconds. The page updates by itself." },
      expired: { title: "This link has expired", body: "Ask the store for a new one, or open your order with its number." },
      off: { title: "This link was turned off", body: "Nothing can be paid with it. Ask the store for a new one, or open your order with its number." },
      unknown: { title: "Open your order to pay", body: "This link is not complete, or it was opened on another device. Open the link you received again, or find your order with its number." },
      closed: { title: "This order can't be paid", body: "It was cancelled, refunded or changed. Ask the store if you think this is wrong." },
      no_online_method: { title: "Online payment is off", body: "The store is not taking online payments right now. Ask the store how to pay." },
      checkout_expired: { title: "This checkout has expired", body: "The items are no longer held for you. Place the order again to pay." },
      attempts: { title: "Too many payment attempts", body: "No more payments can start for this order today. Try again tomorrow, or ask the store how to pay." },
      busy: { title: "Another payment is in progress", body: "Someone is paying or changing this order right now. Wait a minute, then try again." },
      method_unavailable: { title: "Online payment is not available", body: "It may come back soon. Try again later, or ask the store how to pay." },
      method_not_accepted: { title: "Online payment is not available", body: "The store's payment methods can't take this order. Ask the store how to pay." },
      unavailable: { title: "The page could not load", body: "Nothing was charged. Try again in a moment." },
    },
    tryAgain: "Try again",
    startOver: "Pay another way or change the order",
    startOverHelp: "This cancels the unpaid order and opens your cart again, with your details.",
    startOverHelpCash: "This cancels the unpaid order and opens your cart again, with your details. You can choose cash on delivery there.",
    endedTitle: (number) => (number ? `Order ${number} ended without payment` : "This order ended without payment"),
    endedMoney: {
      none: "No money was taken for it.",
      returned: "Your payment for it came too late, so that money goes back to you.",
      open: "If you paid for it just now, that money goes back to you.",
    },
    endedNext: "Its items are no longer held for you.",
    openCart: "Open your cart",
    latestOrder: "View your latest order",
    trackOrder: "Find your order",
    viewOrder: "View your order",
    shop: "Go to the store",
  },
  bn: {
    title: "অর্ডারের টাকা পরিশোধ করুন",
    greeting: (name) => `হ্যালো ${name},`,
    dueNow: "যত টাকা দিতে হবে",
    dueDeposit: "এখন অগ্রিম দিতে হবে",
    dueRest: "বাকি আছে",
    pay: (amount) => `${amount} পরিশোধ করুন`,
    payRest: (amount) => `বাকি ${amount} পরিশোধ করুন`,
    partReceived: (paid, rest) => `আমরা ${paid} পেয়েছি। ${rest} বাকি আছে।`,
    partReceivedCash: {
      on_delivery: (paid, rest) => `আমরা ${paid} পেয়েছি। পণ্য হাতে পাওয়ার সময় ${rest} নগদে দেবেন।`,
      at_pickup: (paid, rest) => `আমরা ${paid} পেয়েছি। নিতে আসার সময় ${rest} নগদে দেবেন।`,
      at_service: (paid, rest) => `আমরা ${paid} পেয়েছি। কাজ শেষ হলে ${rest} নগদে দেবেন।`,
    },
    payInstead: (amount) => `নগদের বদলে অনলাইনে ${amount} দিন`,
    payInsteadNote: "এই টাকা নগদে দেওয়ার কথা। এখন অনলাইনে দেওয়া আপনার ইচ্ছা।",
    methods: "যেভাবে টাকা দেবেন",
    deliveryTo: "ডেলিভারির এলাকা",
    phone: "ফোন",
    cashNote: {
      on_delivery: "এই টাকা পণ্য হাতে পাওয়ার সময় নগদে দেওয়ার কথা। এখানে দিলে তখন আর কিছু দিতে হবে না।",
      at_pickup: "এই টাকা নিতে আসার সময় নগদে দেওয়ার কথা। এখানে দিলে তখন আর কিছু দিতে হবে না।",
      at_service: "এই টাকা কাজ শেষ হলে নগদে দেওয়ার কথা। এখানে দিলে তখন আর কিছু দিতে হবে না।",
    },
    leaving: (provider) => `${provider} খোলা হচ্ছে…`,
    leavingLink: "পেমেন্টে যান",
    notice: {
      failed: "পেমেন্ট সম্পন্ন হয়নি। আবার চেষ্টা করতে পারেন।",
      received: "আপনার টাকা আমরা পেয়েছি। বাকিটাও এখানে দিতে পারবেন।",
      unconfirmed: "এই পেমেন্ট আমরা এখনো পাইনি। আপনার অ্যাকাউন্ট থেকে টাকা কেটে গেলে আবার দেবেন না, আগে দোকানকে জিজ্ঞেস করুন।",
      start_failed: "পেমেন্ট শুরু করা যায়নি। আবার চেষ্টা করুন, অথবা অন্য উপায় বেছে নিন।",
      amount_changed: "পেজটি খোলা থাকতেই দোকান অর্ডারটি বদলেছে, কোনো টাকা কাটা হয়নি। নতুন পরিমাণ দেখে তারপর পেমেন্ট করুন।",
      card_script: "এখানে কার্ডে টাকা দিতে জাভাস্ক্রিপ্ট লাগে। সেটি চালু করুন, অথবা অন্য উপায় বেছে নিন।",
    },
    state: {
      paid: { title: "এই অর্ডারের টাকা পরিশোধ হয়েছে", body: "ধন্যবাদ। আর কিছু দিতে হবে না।" },
      held: { title: "আপনার কার্ড অনুমোদিত হয়েছে", body: "এখনো কোনো টাকা কাটা হয়নি, আপনাকে আর কিছু করতে হবে না। দোকান পেমেন্টটি নিশ্চিত করবে।" },
      checking: { title: "আপনার পেমেন্ট দেখা হচ্ছে", body: "কয়েক সেকেন্ড লাগবে। পেজটি নিজে থেকেই আপডেট হবে।" },
      expired: { title: "লিংকটির মেয়াদ শেষ", body: "দোকানের কাছে নতুন লিংক চান, অথবা অর্ডার নম্বর দিয়ে অর্ডারটি খুলুন।" },
      off: { title: "লিংকটি বন্ধ করা হয়েছে", body: "এটি দিয়ে আর টাকা দেওয়া যাবে না। দোকানের কাছে নতুন লিংক চান, অথবা অর্ডার নম্বর দিয়ে অর্ডারটি খুলুন।" },
      unknown: { title: "টাকা দিতে আপনার অর্ডারটি খুলুন", body: "লিংকটি অসম্পূর্ণ, অথবা অন্য ডিভাইসে খোলা হয়েছিল। যে লিংক পেয়েছেন সেটি আবার খুলুন, অথবা অর্ডার নম্বর দিয়ে খুঁজুন।" },
      closed: { title: "এই অর্ডারের টাকা দেওয়া যাবে না", body: "অর্ডারটি বাতিল, রিফান্ড বা বদল করা হয়েছে। ভুল মনে হলে দোকানের সাথে কথা বলুন।" },
      no_online_method: { title: "অনলাইন পেমেন্ট বন্ধ আছে", body: "দোকানটি এখন অনলাইনে টাকা নিচ্ছে না। কীভাবে দেবেন, দোকানকে জিজ্ঞেস করুন।" },
      checkout_expired: { title: "এই চেকআউটের মেয়াদ শেষ", body: "পণ্যগুলো আর আপনার জন্য রাখা নেই। টাকা দিতে আবার অর্ডার করুন।" },
      attempts: { title: "অনেকবার চেষ্টা করা হয়েছে", body: "আজ এই অর্ডারে আর পেমেন্ট শুরু করা যাবে না। আগামীকাল আবার চেষ্টা করুন, অথবা কীভাবে দেবেন দোকানকে জিজ্ঞেস করুন।" },
      busy: { title: "আরেকটি পেমেন্ট চলছে", body: "কেউ এখন এই অর্ডারের টাকা দিচ্ছেন বা অর্ডারটি বদলাচ্ছেন। এক মিনিট পর আবার চেষ্টা করুন।" },
      method_unavailable: { title: "অনলাইন পেমেন্ট এখন পাওয়া যাচ্ছে না", body: "শিগগিরই ফিরতে পারে। পরে আবার চেষ্টা করুন, অথবা দোকানকে জিজ্ঞেস করুন।" },
      method_not_accepted: { title: "অনলাইন পেমেন্ট পাওয়া যাচ্ছে না", body: "দোকানের পেমেন্ট মাধ্যমগুলো এই অর্ডারের টাকা নিতে পারে না। কীভাবে দেবেন, দোকানকে জিজ্ঞেস করুন।" },
      unavailable: { title: "পেজটি খোলা যায়নি", body: "কোনো টাকা কাটা হয়নি। একটু পর আবার চেষ্টা করুন।" },
    },
    tryAgain: "আবার চেষ্টা করুন",
    startOver: "অন্যভাবে টাকা দিন বা অর্ডার বদলান",
    startOverHelp: "এতে টাকা না দেওয়া অর্ডারটি বাতিল হবে, আর আপনার তথ্যসহ কার্ট আবার খুলবে।",
    startOverHelpCash: "এতে টাকা না দেওয়া অর্ডারটি বাতিল হবে, আর আপনার তথ্যসহ কার্ট আবার খুলবে। সেখানে ক্যাশ অন ডেলিভারি বেছে নিতে পারবেন।",
    endedTitle: (number) => (number ? `${number} নম্বর অর্ডারটি টাকা ছাড়াই শেষ হয়েছে` : "অর্ডারটি টাকা ছাড়াই শেষ হয়েছে"),
    endedMoney: {
      none: "এর জন্য কোনো টাকা কাটা হয়নি।",
      returned: "এর টাকা দেরিতে এসেছে, তাই সেই টাকা আপনার কাছে ফেরত যাবে।",
      open: "এইমাত্র এর জন্য টাকা দিয়ে থাকলে সেই টাকা আপনার কাছে ফেরত যাবে।",
    },
    endedNext: "এর পণ্যগুলো আর আপনার জন্য রাখা নেই।",
    openCart: "আপনার কার্ট খুলুন",
    latestOrder: "আপনার সর্বশেষ অর্ডার দেখুন",
    trackOrder: "অর্ডার খুঁজুন",
    viewOrder: "আপনার অর্ডার দেখুন",
    shop: "দোকানে যান",
  },
};

export function payCopy(language: string | null | undefined): PayCopy {
  return COPY[storefrontLanguage(language)];
}
