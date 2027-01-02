// The words around buyer and staff messages (order email frame, support
// request names, one-time codes), in the store's checkout language. The
// message text itself is the merchant's template (notification-templates.ts).
import type { CustomerRequestType } from "../settings/browser";
import { formatNumber } from "@scalius/shared/locale-format";
import { CASH_PAYMENT_LABELS_EN, type CashCollectionPoint } from "@scalius/shared/order-payment-methods";
import { pluralCategory } from "@scalius/shared/locale-words";

export type MessageLanguage = "en" | "bn";

/**
 * What a cash order's message is about besides the whole order still to come:
 * one parcel of several (the cash is the whole order's, not this parcel's), or
 * an order already handed over, whose cash is not due at a door any more.
 */
export type CashMessageSubject = "parcel" | "delivered";

type RequestStatus = "submitted" | "under_review" | "approved" | "rejected" | "withdrawn" | "completed";

export interface MessageCopy {
  greeting: (name: string) => string;
  request: Record<CustomerRequestType | "other", string>;
  requestStatus: Record<RequestStatus | "other", string>;
  orderSummary: string;
  items: string;
  itemUnavailable: string;
  /** "Quantity: 2", the count already in the message's digits. */
  quantity: (quantity: string) => string;
  subtotal: string;
  delivery: string;
  pickup: string;
  /** One gift card that paid part of the order, from its masked number; also store credit. */
  giftCard: (card: string) => string;
  /** What is left to pay. */
  amountDue: string;
  /** The same where it is cash, named for where it is paid. */
  cashDue: Record<CashCollectionPoint, string>;
  /** What came in for the order, gift cards apart; `online` when none of it came by hand. */
  paidRow: (online: boolean) => string;
  /** One discount line's word; the name follows via the shared discount name rule. */
  discount: string;
  /** Delivery that cost the buyer nothing. */
  free: string;
  /** The fee a waiver or free-delivery discount replaced, in the text part. */
  was: (amount: string) => string;
  tax: string;
  taxIncluded: string;
  total: string;
  amountsUnavailable: string;
  payment: string;
  refunded: string;
  partiallyRefunded: string;
  /** A refund issued as store credit: the amount and the new gift card's last 4. */
  storeCreditRefund: (amount: string, last4: string | null) => string;
  nothingDue: string;
  paid: string;
  partiallyPaid: string;
  /** Opens the payment line of an order paid in part: what came in. */
  received: (amount: string, online: boolean) => string;
  /** Ends it where the rest is asked for now. */
  leftToPay: (due: string) => string;
  /** Cash still due, named for where it is paid (`cashCollectionPoint`): on delivery, at pickup, on service. */
  cod: (due: string | null, received: string | null, at: CashCollectionPoint, about?: CashMessageSubject) => string;
  /** An invoice (net terms): what is left to pay and the date it is due by. */
  invoice: (due: string | null, dueDate: string, received: string | null) => string;
  paymentNotCompleted: string;
  deliveryAddress: string;
  payNow: (amount: string) => string;
  /** The same button on a cash order, which may stay cash. */
  payOnlineInstead: (amount: string) => string;
  /** An amount paid in cash, with where: "৳2,560 on delivery". */
  inCash: (amount: string, at: CashCollectionPoint) => string;
  /** A deposit asked for now, and the rest paid where the order's cash is. */
  nowAndLater: (now: string, later: string, at: CashCollectionPoint) => string;
  /** A deposit asked for now, and the rest paid later. */
  nowAndRest: (now: string, later: string) => string;
  /** Heads the buyer's name and phone when nothing is delivered. */
  contact: string;
  viewOrder: string;
  trackOrder: string;
  visitStore: string;
  needHelp: string;
  /** The staff "new order" email. */
  staffOrder: {
    subject: (store: string | null, order: string, customer: string) => string;
    body: (customer: string, order: string, total: string) => string;
    action: string;
  };
  /** Staff alerts a domain raises about an order (push title, push/email body). `order` is "#1057". */
  staffAlert: {
    review_pending: { title: string; body: (order: string) => string };
    digital_keys_exhausted: { title: string; body: (order: string) => string };
    payment_disputed: { title: string; body: (order: string) => string };
    emailSubject: (store: string | null, title: string) => string;
    action: string;
  };
  /** Staff push when a webhook endpoint is disabled after sustained failure. `host` is the endpoint's host name. */
  webhookDisabled: { title: string; body: (host: string) => string };
  /** Staff push when a provider refused the store's own setup, so the channel's messages wait. */
  channelBlocked: {
    channel: Record<"email" | "sms" | "whatsapp" | "push", string>;
    title: (channel: string) => string;
    body: (channel: string) => string;
    /** The provider was not asked: the saved key cannot be opened any more. */
    keyUnreadable: (channel: string) => string;
    /** Nobody was asked: the channel was never set up. */
    notSetUp: (channel: string) => string;
    /** The sender takes no more until its limit opens again. */
    limitReached: (channel: string) => string;
    /** The same of marketing email alone, which stops no other message. */
    marketing: { title: string; body: string; notChosen: string };
  };
  /** The email somebody of the store sends to see that its sender works. */
  testEmail: { subject: (store: string | null) => string; body: string };
  /** Staff push when Meta refuses the WhatsApp template of sign-in codes. */
  codeTemplateRefused: { title: string; body: string };
  /** Staff push when download links or gift cards waited 30 days for a channel and were given up. `orders` lists the first ones ("" for none), `more` counts the rest. */
  goodsNotSent: { title: (messages: number) => string; body: (orders: string, more: number) => string };
  /** Staff push when an ad platform refuses the store's saved settings, so its purchases wait. `days` is how old a purchase it still takes. */
  adPurchasesHeld: { title: (platform: string) => string; body: (platform: string, days: number) => string };
  /** Staff push when a market's exchange rate app has given no new rate for half a day; `stopped`: orders there are refused already. */
  oldRate: { title: (market: string, stopped: boolean) => string; body: (app: string, stopped: boolean) => string };
  /** Staff push when saved settings hold a value that does not parse. `names` lists them ("checkout: partialPaymentAmount"). */
  settingsUnreadable: { title: string; body: (names: string) => string };
  /** Staff push when a gateway's payment events cannot be verified: its settings are missing or unreadable. */
  paymentCallbacksRefused: { title: (gateway: string) => string; body: (gateway: string) => string };
  /** Staff push when the platform revoked an AI connection because one of its refresh tokens was used twice. `name` is the connection's name. */
  agentRefreshTokenReused: { title: string; body: (name: string) => string };
  /** To the owner of an AI connection whose changes wait for their approval. `name` is the connection, null when several wait; `wants` is one change's English action phrase ("refund money on an order"). */
  agentApprovalWaiting: { title: string; body: (name: string | null, count: number, wants: string | null) => string; action: string };
  /** Thread notifications: a reply to the buyer, a new buyer message to staff. `order` is "#1057" or null. */
  conversation: {
    sharedProducts: (count: number) => string;
    staffTitle: (order: string | null) => string;
    staffBody: string;
    staffEmailSubject: (store: string | null, order: string | null, customer: string) => string;
    staffEmailBody: (customer: string, order: string | null) => string;
    staffAction: string;
  };
  otp: {
    subject: (code: string, store: string | null) => string;
    /** `order` is the formatted order number ("#1057") for order codes. */
    intro: Record<"sign_in" | "order_payment_recovery" | "order_lookup", (store: string | null, order: string | null) => string>;
    expires: string;
    ignore: string;
    sms: (code: string, store: string | null) => string;
    /** A code that moves the account's sign-in phone to `phone` (its last digits, `•••022`): not a sign-in, and it says so. */
    phoneChange: {
      subject: (code: string, store: string | null) => string;
      intro: (store: string | null, phone: string) => string;
      warning: string;
      sms: (code: string, store: string | null, phone: string) => string;
    };
    /** The notice to the identity that signed in before, once the sign-in phone moved to `phone`. */
    phoneChanged: {
      subject: (store: string | null) => string;
      body: (store: string | null, phone: string) => string;
      sms: (store: string | null, phone: string) => string;
    };
  };
  /** Customers & marketing: the e-mail double opt-in and marketing mail footer. */
  marketing: {
    optInSubject: (store: string | null) => string;
    optInBody: (store: string | null) => string;
    optInAction: string;
    optInIgnore: string;
    /** Marketing mail footer: why the buyer got it and how to stop. */
    footer: (store: string | null) => string;
    unsubscribe: string;
  };
}

const CASH_WHEN_EN: Record<CashCollectionPoint, string> = { delivery: "on delivery", pickup: "at pickup", service: "on service" };
const CASH_WHEN_BN: Record<CashCollectionPoint, string> = { delivery: "ডেলিভারির সময়", pickup: "সংগ্রহের সময়", service: "সেবার সময়" };

const EN: MessageCopy = {
  greeting: (name) => (name ? `Hi ${name},` : "Hi,"),
  request: {
    cancel_pre_shipment: "cancellation request",
    return: "return request",
    refund: "refund request",
    other: "request",
  },
  requestStatus: {
    submitted: "submitted",
    under_review: "under review",
    approved: "approved",
    rejected: "declined",
    withdrawn: "withdrawn",
    completed: "complete",
    other: "updated",
  },
  orderSummary: "Order summary",
  items: "Items",
  itemUnavailable: "Item name unavailable",
  quantity: (quantity) => `Quantity: ${quantity}`,
  subtotal: "Subtotal",
  delivery: "Delivery",
  pickup: "Pickup",
  giftCard: (card) => `Gift card ${card}`,
  amountDue: "Amount due",
  cashDue: { delivery: "Due on delivery", pickup: "Due at pickup", service: "Due on service" },
  paidRow: (online) => (online ? "Paid online" : "Paid"),
  discount: "Discount",
  free: "Free",
  was: (amount) => `(was ${amount})`,
  tax: "Tax",
  taxIncluded: "included",
  total: "Total",
  amountsUnavailable: "Order amounts are unavailable in this email.",
  payment: "Payment",
  refunded: "Refunded. No payment is due.",
  partiallyRefunded: "Partially refunded. No payment is due.",
  storeCreditRefund: (amount, last4) => `${amount} as store credit on a gift card${last4 ? ` ending ${last4}` : ""}. Use it at checkout.`,
  nothingDue: "No payment is due for this order.",
  paid: "Paid",
  partiallyPaid: "Partially paid.",
  received: (amount, online) => `${amount} received${online ? " online" : ""}.`,
  leftToPay: (due) => `${due} left to pay.`,
  cod: (due, received, at, about) => {
    const lead = received ? `${received} ` : "";
    if (due && about === "delivered") return `${lead}${CASH_PAYMENT_LABELS_EN[at]}: ${due}.`;
    if (due && about === "parcel") return `${lead}${CASH_PAYMENT_LABELS_EN[at]}. ${due} due for the whole order.`;
    return `${received ?? `${CASH_PAYMENT_LABELS_EN[at]}.`} ${due ? `${due} due ${CASH_WHEN_EN[at]}.` : `Payment is due ${CASH_WHEN_EN[at]}.`}`;
  },
  invoice: (due, dueDate, received) =>
    `${received ?? "Pay later by invoice."} ${due ? `${due} due by ${dueDate}.` : `Payment is due by ${dueDate}.`}`,
  paymentNotCompleted: "Payment not completed",
  deliveryAddress: "Delivery address",
  payNow: (amount) => `Pay ${amount} now`,
  payOnlineInstead: (amount) => `Pay ${amount} online instead of cash`,
  inCash: (amount, at) => `${amount} ${CASH_WHEN_EN[at]}`,
  nowAndLater: (now, later, at) => `${now} now, ${later} ${CASH_WHEN_EN[at]}`,
  nowAndRest: (now, later) => `${now} now, ${later} later`,
  contact: "Contact",
  viewOrder: "View your order",
  trackOrder: "Track your order",
  visitStore: "Visit store",
  needHelp: "Need help?",
  staffOrder: {
    subject: (store, order, customer) => `${store ? `[${store}] ` : ""}Order ${order} placed by ${customer}`,
    body: (customer, order, total) => `${customer} placed order ${order}${total ? ` for ${total}` : ""}.`,
    action: "View order",
  },
  staffAlert: {
    review_pending: {
      title: "New review waiting for approval",
      body: (order) => `A review for order ${order} is waiting for approval.`,
    },
    digital_keys_exhausted: {
      title: "Automatic delivery waiting",
      body: (order) => `Part of order ${order} could not be delivered automatically. Import licence keys, make its file ready or fix the gift card's value; it is delivered on the next run.`,
    },
    payment_disputed: {
      title: "A payment was disputed",
      body: (order) => `The buyer of order ${order} disputed their payment with their bank. Answer the dispute before its deadline; don't refund it.`,
    },
    emailSubject: (store, title) => `${store ? `[${store}] ` : ""}${title}`,
    action: "View order",
  },
  agentRefreshTokenReused: {
    title: "AI connection revoked: possible stolen key",
    body: (name) => `A sign-in key of ${name} was used twice, which means someone else may have a copy. The connection was revoked and no longer has access. Review its activity in Settings → AI and apps, then connect the assistant again if you trust it.`,
  },
  agentApprovalWaiting: {
    title: "An AI assistant is waiting for your approval",
    body: (name, count, wants) => `${name ?? "Your AI assistants"} ${wants ? `wants to ${wants}` : `asked for ${count === 1 ? "a change" : `${formatNumber(count, "en")} changes`}`}. Only you can approve it, and nothing has changed yet. Open to approve or decline: a request ends 30 minutes after it was made.`,
    action: "Review the request",
  },
  paymentCallbacksRefused: {
    title: (gateway) => `${gateway} payments are not being recorded`,
    body: (gateway) => `${gateway} is reporting payments, but its key is missing or cannot be read. Orders paid with ${gateway} stay unpaid until the key is corrected in Settings → Payments. If you cannot change it, tell the store's owner. ${gateway} sends the payments again after that.`,
  },
  channelBlocked: {
    channel: { email: "Email", sms: "SMS", whatsapp: "WhatsApp", push: "Push" },
    title: (channel) => `${channel} messages are not going out`,
    body: (channel) => `The ${channel} provider refused your store's settings. Customer messages are waiting and go out once it works again. Check it in Settings → Notifications.`,
    keyUnreadable: (channel) => `The saved ${channel} key can no longer be opened. Customer messages are waiting and go out once you save the key again. Start in Settings → Notifications.`,
    notSetUp: (channel) => `${channel} isn't set up yet. Messages are waiting and go out once it is. Set it up in Settings → Notifications.`,
    limitReached: (channel) => `The ${channel} provider takes no more messages for now: its limit is used up. Customer messages are waiting and go out when it opens again. To send them sooner, choose another one in Settings → Notifications.`,
    marketing: {
      title: "Marketing emails are not going out",
      body: "The service for your marketing emails did not take them. Order messages and sign-in codes go out as before. Check it in Settings → Notifications.",
      notChosen: "No service is chosen for them yet. Order messages and sign-in codes go out as before. Choose one in Settings → Notifications.",
    },
  },
  testEmail: {
    subject: (store) => `Test email from ${store ?? "your store"}`,
    body: "This email came from your store. If you can read it, sending works.",
  },
  codeTemplateRefused: {
    title: "WhatsApp sign-in codes are not going out",
    body: "Meta refused your sign-in code template. In WhatsApp Manager, check that it is an approved Authentication template with a copy code button. Then check its name and language in Settings → Notifications.",
  },
  settingsUnreadable: {
    title: "A saved setting can't be read",
    body: (names) => `Your store uses the default in its place: ${names}. Nothing else is affected, and the saved value is still there. Open that page in Settings, choose the value again and save.`,
  },
  oldRate: {
    title: (market, stopped) => stopped ? `Buyers in ${market} can't order` : `Buyers in ${market} can't order for much longer`,
    body: (app, stopped) => `${app} has given no new exchange rate for ${stopped ? "more than a day" : "half a day"}. Check the app, or type a rate yourself in Settings → Markets.`,
  },
  adPurchasesHeld: {
    title: (platform) => `${platform} is not getting your sales`,
    body: (platform, days) => `${platform} does not accept the settings your store has saved. Your sales are waiting: save a new access key in Settings → Integrations and they go out. After ${formatNumber(days, "en")} days ${platform} no longer takes a sale.`,
  },
  goodsNotSent: {
    title: (messages) => `${formatNumber(messages, "en")} download or gift card ${pluralCategory(messages, "en") === "one" ? "message was" : "messages were"} never sent`,
    body: (orders, more) => `They waited 30 days for a message channel that did not work.${orders ? ` Orders: ${orders}${more > 0 ? ` and ${formatNumber(more, "en")} more` : ""}.` : ""} Give these customers what they bought another way, and check Settings → Notifications.`,
  },
  webhookDisabled: {
    title: "Webhook turned off",
    body: (host) => `Deliveries to ${host} failed for a day, so the webhook was turned off. Fix the endpoint, then turn it back on in Settings → Webhooks.`,
  },
  conversation: {
    sharedProducts: (count) => `Shared ${formatNumber(count, "en")} ${pluralCategory(count, "en") === "one" ? "product" : "products"}`,
    staffTitle: (order) => (order ? `New message about ${order}` : "New customer message"),
    staffBody: "Open the inbox to read and reply.",
    staffEmailSubject: (store, order, customer) => `${store ? `[${store}] ` : ""}New message from ${customer}${order ? ` about ${order}` : ""}`,
    staffEmailBody: (customer, order) => `${customer} sent a message${order ? ` about order ${order}` : ""}. Open the inbox to read and reply.`,
    staffAction: "Open inbox",
  },
  otp: {
    subject: (code, store) => (store ? `${code} is your ${store} code` : `${code} is your verification code`),
    intro: {
      sign_in: (store) => `Use this code to sign in or create your account${store ? ` at ${store}` : ""}.`,
      order_payment_recovery: (store, order) =>
        `Use this code to finish paying for ${order ? `order ${order}` : "your order"}${store ? ` at ${store}` : ""}.`,
      order_lookup: (store, order) => `Use this code to view ${order ? `order ${order}` : "your order"}${store ? ` at ${store}` : ""}.`,
    },
    expires: "This code expires in 5 minutes.",
    ignore: "If you didn't ask for this code, you can ignore this email.",
    sms: (code, store) => `${code} is your ${store ? `${store} ` : "verification "}code. It expires in 5 minutes. Don't share it.`,
    phoneChange: {
      subject: (code, store) => `${code} confirms a phone change${store ? ` at ${store}` : ""}`,
      intro: (store, phone) => `Someone asked to change the phone you sign in with${store ? ` at ${store}` : ""} to the number ending ${phone}. Use this code only if that was you.`,
      warning: "If this wasn't you, don't share this code with anyone. Sign in and contact the store.",
      sms: (code, store, phone) => `${code} changes your ${store ? `${store} ` : ""}sign-in phone to the number ending ${phone}. Not you? Don't share it.`,
    },
    phoneChanged: {
      subject: (store) => `Your sign-in phone${store ? ` at ${store}` : ""} changed`,
      body: (store, phone) => `The phone you sign in with${store ? ` at ${store}` : ""} is now the number ending ${phone}, and you were signed out on other devices. If this wasn't you, contact the store right away.`,
      sms: (store, phone) => `Your ${store ? `${store} ` : ""}sign-in phone is now the number ending ${phone}. Not you? Contact the store now.`,
    },
  },
  marketing: {
    optInSubject: (store) => (store ? `Confirm your subscription to ${store}` : "Confirm your subscription"),
    optInBody: (store) => `Tap the button below to get news and offers${store ? ` from ${store}` : ""} by email.`,
    optInAction: "Confirm subscription",
    optInIgnore: "If you didn't ask for this, ignore this email. You won't be subscribed.",
    footer: (store) => `You get this email because you subscribed to news and offers${store ? ` from ${store}` : ""}.`,
    unsubscribe: "Unsubscribe",
  },
};

const BN: MessageCopy = {
  greeting: (name) => (name ? `হ্যালো ${name},` : "হ্যালো,"),
  request: {
    cancel_pre_shipment: "বাতিলের অনুরোধ",
    return: "রিটার্নের অনুরোধ",
    refund: "রিফান্ডের অনুরোধ",
    other: "অনুরোধ",
  },
  requestStatus: {
    submitted: "জমা হয়েছে",
    under_review: "পর্যালোচনায় আছে",
    approved: "অনুমোদিত হয়েছে",
    rejected: "গ্রহণ করা হয়নি",
    withdrawn: "প্রত্যাহার করা হয়েছে",
    completed: "সম্পন্ন হয়েছে",
    other: "আপডেট হয়েছে",
  },
  orderSummary: "অর্ডারের বিবরণ",
  items: "পণ্য",
  itemUnavailable: "পণ্যের নাম পাওয়া যায়নি",
  quantity: (quantity) => `পরিমাণ: ${quantity}`,
  subtotal: "সাবটোটাল",
  delivery: "ডেলিভারি",
  pickup: "সংগ্রহ",
  giftCard: (card) => `গিফট কার্ড ${card}`,
  amountDue: "পরিশোধযোগ্য টাকা",
  cashDue: { delivery: "ডেলিভারির সময় পরিশোধযোগ্য", pickup: "সংগ্রহের সময় পরিশোধযোগ্য", service: "সেবার সময় পরিশোধযোগ্য" },
  paidRow: (online) => (online ? "অনলাইনে পরিশোধিত" : "পরিশোধিত"),
  discount: "ছাড়",
  free: "ফ্রি",
  was: (amount) => `(আগে ছিল ${amount})`,
  tax: "ট্যাক্স",
  taxIncluded: "দামের মধ্যে ধরা",
  total: "মোট",
  amountsUnavailable: "এই ইমেইলে অর্ডারের টাকার হিসাব দেখানো যাচ্ছে না।",
  payment: "পেমেন্ট",
  refunded: "রিফান্ড দেওয়া হয়েছে। কোনো টাকা বাকি নেই।",
  partiallyRefunded: "আংশিক রিফান্ড দেওয়া হয়েছে। কোনো টাকা বাকি নেই।",
  storeCreditRefund: (amount, last4) => `${amount} স্টোর ক্রেডিট হিসেবে একটি গিফট কার্ডে${last4 ? ` (শেষ চার অক্ষর ${last4})` : ""} দেওয়া হয়েছে। চেকআউটে ব্যবহার করুন।`,
  nothingDue: "এই অর্ডারের জন্য কোনো টাকা দিতে হবে না।",
  paid: "পরিশোধিত",
  partiallyPaid: "আংশিক পরিশোধিত।",
  received: (amount, online) => `${online ? "অনলাইনে " : ""}${amount} পেয়েছি।`,
  leftToPay: (due) => `বাকি আছে ${due}।`,
  cod: (due, received, at, about) => {
    const lead = received ? `${received} ` : "";
    const name = { delivery: "ক্যাশ অন ডেলিভারি", pickup: "সংগ্রহের সময় পরিশোধ", service: "সেবার সময় পরিশোধ" }[at];
    if (due && about === "delivered") return `${lead}${name}: ${due}।`;
    if (due && about === "parcel") return `${lead}${name}। পুরো অর্ডারের জন্য ${due} দিতে হবে।`;
    return `${received ?? `${name}।`} ${due ? `${CASH_WHEN_BN[at]} ${due} দিতে হবে।` : `${CASH_WHEN_BN[at]} টাকা দিতে হবে।`}`;
  },
  invoice: (due, dueDate, received) =>
    `${received ?? "পরে ইনভয়েসে পরিশোধ।"} ${due ? `${dueDate}-এর মধ্যে ${due} পরিশোধ করুন।` : `${dueDate}-এর মধ্যে পরিশোধ করুন।`}`,
  paymentNotCompleted: "পেমেন্ট সম্পন্ন হয়নি",
  deliveryAddress: "ডেলিভারি ঠিকানা",
  payNow: (amount) => `এখনই ${amount} পরিশোধ করুন`,
  payOnlineInstead: (amount) => `নগদের বদলে অনলাইনে ${amount} দিন`,
  inCash: (amount, at) => `${CASH_WHEN_BN[at]} ${amount}`,
  nowAndLater: (now, later, at) => `এখন ${now}, ${CASH_WHEN_BN[at]} ${later}`,
  nowAndRest: (now, later) => `এখন ${now}, পরে ${later}`,
  contact: "যোগাযোগ",
  viewOrder: "আপনার অর্ডার দেখুন",
  trackOrder: "অর্ডার ট্র্যাক করুন",
  visitStore: "স্টোরে যান",
  needHelp: "কোনো সাহায্য লাগবে?",
  staffOrder: {
    subject: (store, order, customer) => `${store ? `[${store}] ` : ""}${customer} অর্ডার ${order} করেছেন`,
    body: (customer, order, total) => `${customer} অর্ডার ${order} করেছেন${total ? `, মোট ${total}` : ""}।`,
    action: "অর্ডার দেখুন",
  },
  staffAlert: {
    review_pending: {
      title: "নতুন রিভিউ অনুমোদনের অপেক্ষায়",
      body: (order) => `অর্ডার ${order}-এর একটি রিভিউ অনুমোদনের অপেক্ষায় আছে।`,
    },
    digital_keys_exhausted: {
      title: "স্বয়ংক্রিয় ডেলিভারি অপেক্ষায়",
      body: (order) => `অর্ডার ${order}-এর একটি অংশ স্বয়ংক্রিয়ভাবে ডেলিভারি করা যায়নি। লাইসেন্স কী যোগ করুন, ফাইলটি প্রস্তুত করুন বা গিফট কার্ডের মূল্য ঠিক করুন; পরের রানে ডেলিভারি হবে।`,
    },
    payment_disputed: {
      title: "একটি পেমেন্ট নিয়ে বিরোধ উঠেছে",
      body: (order) => `অর্ডার ${order}-এর কাস্টমার তাঁর ব্যাংকে পেমেন্টটি নিয়ে আপত্তি জানিয়েছেন। নির্ধারিত সময়ের আগে বিরোধের জবাব দিন; রিফান্ড করবেন না।`,
    },
    emailSubject: (store, title) => `${store ? `[${store}] ` : ""}${title}`,
    action: "অর্ডার দেখুন",
  },
  agentRefreshTokenReused: {
    title: "এআই সংযোগ বাতিল: কী চুরি হয়ে থাকতে পারে",
    body: (name) => `${name}-এর একটি সাইন-ইন কী দুবার ব্যবহার করা হয়েছে, অর্থাৎ অন্য কারও কাছে এর একটি কপি থাকতে পারে। সংযোগটি বাতিল করা হয়েছে এবং এর আর কোনো অ্যাক্সেস নেই। সেটিংস → এআই ও অ্যাপস থেকে এর কার্যকলাপ দেখুন, তারপর বিশ্বাস করলে অ্যাসিস্ট্যান্টটি আবার সংযুক্ত করুন।`,
  },
  agentApprovalWaiting: {
    title: "একটি এআই অ্যাসিস্ট্যান্ট আপনার অনুমোদনের অপেক্ষায়",
    body: (name, count) => `${name ?? "আপনার এআই অ্যাসিস্ট্যান্টগুলো"} ${formatNumber(count, "bn-BD")}টি পরিবর্তন করতে চায়, যা শুধু আপনিই অনুমোদন করতে পারেন। এখনো কিছু বদলায়নি। অনুরোধটি খুলে অনুমোদন বা প্রত্যাখ্যান করুন: অনুরোধ করার ৩০ মিনিট পর এটি শেষ হয়ে যায়।`,
    action: "অনুরোধটি দেখুন",
  },
  paymentCallbacksRefused: {
    title: (gateway) => `${gateway} পেমেন্ট রেকর্ড হচ্ছে না`,
    body: (gateway) => `${gateway} পেমেন্টের খবর পাঠাচ্ছে, কিন্তু এর কী নেই বা পড়া যাচ্ছে না। সেটিংস → পেমেন্ট থেকে কী ঠিক না করা পর্যন্ত ${gateway} দিয়ে পরিশোধ করা অর্ডার অপরিশোধিত থাকবে। আপনি বদলাতে না পারলে স্টোরের মালিককে জানান। এরপর ${gateway} পেমেন্টের খবর আবার পাঠাবে।`,
  },
  channelBlocked: {
    channel: { email: "ইমেইল", sms: "এসএমএস", whatsapp: "হোয়াটসঅ্যাপ", push: "পুশ" },
    title: (channel) => `${channel} মেসেজ যাচ্ছে না`,
    body: (channel) => `${channel} সেবাদাতা আপনার স্টোরের সেটিংস গ্রহণ করেনি। কাস্টমারদের মেসেজ অপেক্ষায় আছে, আবার ঠিক হলে চলে যাবে। সেটিংস → নোটিফিকেশন থেকে দেখে নিন।`,
    keyUnreadable: (channel) => `সেভ করা ${channel} কী আর খোলা যাচ্ছে না। কাস্টমারদের মেসেজ অপেক্ষায় আছে, কী আবার সেভ করলে চলে যাবে। সেটিংস → নোটিফিকেশন থেকে শুরু করুন।`,
    notSetUp: (channel) => `${channel} এখনো সেট আপ করা হয়নি। মেসেজগুলো অপেক্ষায় আছে, সেট আপ করলেই চলে যাবে। সেটিংস → নোটিফিকেশন থেকে সেট আপ করুন।`,
    limitReached: (channel) => `${channel} সেবাদাতার সীমা শেষ, তাই আপাতত আর মেসেজ নিচ্ছে না। কাস্টমারদের মেসেজ অপেক্ষায় আছে, সীমা আবার খুললে চলে যাবে। আগে পাঠাতে চাইলে সেটিংস → নোটিফিকেশন থেকে অন্য সেবা বাছুন।`,
    marketing: {
      title: "মার্কেটিং ইমেইল যাচ্ছে না",
      body: "মার্কেটিং ইমেইলের সেবাটি মেসেজগুলো নেয়নি। অর্ডারের মেসেজ আর সাইন-ইন কোড আগের মতোই যাচ্ছে। সেটিংস → নোটিফিকেশন থেকে দেখে নিন।",
      notChosen: "এগুলোর জন্য এখনো কোনো সেবা বাছা হয়নি। অর্ডারের মেসেজ আর সাইন-ইন কোড আগের মতোই যাচ্ছে। সেটিংস → নোটিফিকেশন থেকে একটি সেবা বেছে নিন।",
    },
  },
  testEmail: {
    subject: (store) => `${store ?? "আপনার স্টোর"} থেকে পরীক্ষামূলক ইমেইল`,
    body: "এই ইমেইলটি আপনার স্টোর থেকে এসেছে। এটি পড়তে পারলে বুঝবেন, পাঠানো ঠিকমতো কাজ করছে।",
  },
  codeTemplateRefused: {
    title: "হোয়াটসঅ্যাপে সাইন-ইন কোড যাচ্ছে না",
    body: "Meta আপনার সাইন-ইন কোডের টেমপ্লেট গ্রহণ করেনি। WhatsApp Manager-এ দেখুন এটি কপি কোড বোতামসহ অনুমোদিত Authentication টেমপ্লেট কি না। তারপর সেটিংস → নোটিফিকেশন থেকে এর নাম ও ভাষা মিলিয়ে নিন।",
  },
  settingsUnreadable: {
    title: "সেভ করা একটি সেটিং পড়া যাচ্ছে না",
    body: (names) => `আপনার স্টোর এর জায়গায় ডিফল্ট মান ব্যবহার করছে: ${names}। অন্য কিছু বদলায়নি, আর সেভ করা মানটি এখনও আছে। সেটিংসে ওই পাতা খুলে মানটি আবার বেছে সেভ করুন।`,
  },
  oldRate: {
    title: (market, stopped) => stopped ? `${market}-এর কাস্টমাররা অর্ডার করতে পারছেন না` : `${market}-এর কাস্টমাররা আর বেশিক্ষণ অর্ডার করতে পারবেন না`,
    body: (app, stopped) => `${app} ${stopped ? "এক দিনের বেশি" : "আধা দিন"} ধরে নতুন এক্সচেঞ্জ রেট দেয়নি। অ্যাপটি দেখুন, অথবা সেটিংস → মার্কেট থেকে নিজে একটি রেট লিখুন।`,
  },
  adPurchasesHeld: {
    title: (platform) => `${platform} আপনার বিক্রির খবর পাচ্ছে না`,
    body: (platform, days) => `আপনার স্টোরে সেভ করা সেটিংস ${platform} গ্রহণ করছে না। বিক্রির খবর অপেক্ষায় আছে: সেটিংস → ইন্টিগ্রেশন থেকে নতুন অ্যাক্সেস কী সেভ করলে চলে যাবে। ${formatNumber(days, "bn-BD")} দিনের পুরোনো বিক্রি ${platform} আর নেয় না।`,
  },
  goodsNotSent: {
    title: (messages) => `${formatNumber(messages, "bn-BD")}টি ডাউনলোড বা গিফট কার্ডের মেসেজ যায়নি`,
    body: (orders, more) => `মেসেজের মাধ্যম কাজ না করায় এগুলো ৩০ দিন অপেক্ষায় ছিল।${orders ? ` অর্ডার: ${orders}${more > 0 ? ` এবং আরও ${formatNumber(more, "bn-BD")}টি` : ""}।` : ""} কাস্টমারদের কেনা জিনিস অন্যভাবে পৌঁছে দিন এবং সেটিংস → নোটিফিকেশন দেখে নিন।`,
  },
  webhookDisabled: {
    title: "ওয়েবহুক বন্ধ করা হয়েছে",
    body: (host) => `${host}-এ এক দিন ধরে ডেলিভারি ব্যর্থ হয়েছে, তাই ওয়েবহুকটি বন্ধ করা হয়েছে। এন্ডপয়েন্ট ঠিক করে সেটিংস → ওয়েবহুক থেকে আবার চালু করুন।`,
  },
  conversation: {
    sharedProducts: (count) => `${formatNumber(count, "bn-BD")}টি পণ্য শেয়ার করা হয়েছে`,
    staffTitle: (order) => (order ? `${order} নিয়ে নতুন মেসেজ` : "কাস্টমারের নতুন মেসেজ"),
    staffBody: "পড়তে ও উত্তর দিতে ইনবক্স খুলুন।",
    staffEmailSubject: (store, order, customer) => `${store ? `[${store}] ` : ""}${customer}-এর নতুন মেসেজ${order ? ` (${order})` : ""}`,
    staffEmailBody: (customer, order) => `${customer} একটি মেসেজ পাঠিয়েছেন${order ? ` (অর্ডার ${order})` : ""}। পড়তে ও উত্তর দিতে ইনবক্স খুলুন।`,
    staffAction: "ইনবক্স খুলুন",
  },
  otp: {
    subject: (code, store) => (store ? `${store}-এর কোড ${code}` : `আপনার যাচাই কোড ${code}`),
    intro: {
      sign_in: (store) => `${store ? `${store}-এ ` : ""}সাইন ইন করতে বা অ্যাকাউন্ট খুলতে এই কোডটি ব্যবহার করুন।`,
      order_payment_recovery: (store, order) =>
        `${store ? `${store}-এ ` : ""}${order ? `অর্ডার ${order}-এর` : "আপনার অর্ডারের"} পেমেন্ট শেষ করতে এই কোডটি ব্যবহার করুন।`,
      order_lookup: (store, order) =>
        `${store ? `${store}-এ ` : ""}${order ? `অর্ডার ${order}` : "আপনার অর্ডার"} দেখতে এই কোডটি ব্যবহার করুন।`,
    },
    expires: "কোডটির মেয়াদ ৫ মিনিট।",
    ignore: "আপনি এই কোড না চাইলে ইমেইলটি উপেক্ষা করুন।",
    sms: (code, store) => `${store ? `${store}-এর` : "আপনার যাচাই"} কোড ${code}। মেয়াদ ৫ মিনিট।`,
    phoneChange: {
      subject: (code, store) => `${store ? `${store}-এ ` : ""}ফোন বদল নিশ্চিত করার কোড ${code}`,
      intro: (store, phone) => `${store ? `${store}-এ ` : ""}আপনার সাইন ইনের ফোন বদলে ${phone} দিয়ে শেষ হওয়া নম্বর করার অনুরোধ এসেছে। আপনি চাইলেই কেবল এই কোড ব্যবহার করুন।`,
      warning: "আপনি না চাইলে কোডটি কাউকে দেবেন না। সাইন ইন করে স্টোরকে জানান।",
      sms: (code, store, phone) => `${code}: ${store ? `${store}-এ ` : ""}ফোন বদলে ${phone} শেষের নম্বর। কাউকে দেবেন না।`,
    },
    phoneChanged: {
      subject: (store) => `${store ? `${store}-এ ` : ""}আপনার সাইন ইনের ফোন বদলেছে`,
      body: (store, phone) => `${store ? `${store}-এ ` : ""}আপনার সাইন ইনের ফোন এখন ${phone} দিয়ে শেষ হওয়া নম্বর, আর অন্য ডিভাইস থেকে আপনাকে সাইন আউট করা হয়েছে। আপনি না করে থাকলে এখনই স্টোরকে জানান।`,
      sms: (store, phone) => `${store ? `${store}-এ ` : ""}নতুন সাইন ইন ফোন ${phone} শেষের নম্বর। আপনি না করলে জানান।`,
    },
  },
  marketing: {
    optInSubject: (store) => (store ? `${store}-এর সাবস্ক্রিপশন নিশ্চিত করুন` : "আপনার সাবস্ক্রিপশন নিশ্চিত করুন"),
    optInBody: (store) => `${store ? `${store}-এর ` : ""}নতুন খবর ও অফার ইমেইলে পেতে নিচের বোতামে চাপুন।`,
    optInAction: "সাবস্ক্রিপশন নিশ্চিত করুন",
    optInIgnore: "আপনি এটি না চাইলে ইমেইলটি উপেক্ষা করুন। আপনাকে সাবস্ক্রাইব করা হবে না।",
    footer: (store) => `আপনি ${store ? `${store}-এর ` : ""}নতুন খবর ও অফার পেতে সাবস্ক্রাইব করেছেন বলে এই ইমেইল পাচ্ছেন।`,
    unsubscribe: "আনসাবস্ক্রাইব করুন",
  },
};

export const MESSAGE_COPY: Record<MessageLanguage, MessageCopy> = { en: EN, bn: BN };

function pick(table: Record<string, string> & { other: string }, key: unknown): string {
  return typeof key === "string" && Object.hasOwn(table, key) ? table[key]! : table.other;
}

/** The support request's type and status words, from the enqueued request facts. */
export function requestCopy(copy: MessageCopy, type: unknown, status: unknown) {
  return { request: pick(copy.request, type), status: pick(copy.requestStatus, status) };
}
