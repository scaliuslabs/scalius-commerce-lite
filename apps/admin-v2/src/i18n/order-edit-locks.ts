import { defineMessages } from "./index";

/**
 * Why an order's items can't be edited, one sentence per server reason: the
 * edit page and the order page's disabled Edit say these, so they are apart
 * from the order form's own catalog.
 */
export const orderEditLockMessages = defineMessages({
  en: {
    lockShipped: "This order has shipped, so its items can't be changed.",
    lockPartSent: "Part of this order was sent, so its customer and address can't be changed.",
    lockUnfinished: "The customer hasn't paid for this checkout yet, so there is nothing to change. Take it as cash on delivery first.",
    lockInvoice: "This order's invoice is issued and lists its items, so they can't be changed. Refund an item, or create a new order for more.",
    lockHeld: "The customer's card is held for the old total. Charge it or release it at the payment provider, then change the items.",
    lockRefunding: "A refund of this order is on its way. Try again once it is done.",
    lockTax: "This order's tax can't be worked out again, so its items can't be changed. Refund an item, or create a new order for more.",
    lockClosed: "This order is cancelled, returned or refunded, so its items can't be changed.",
    lockPaying: "The customer is paying for this order right now. Try again in a few minutes.",
    lockInventory: "Stock for this order needs attention before its items can be changed.",
    lockArchived: "This order is archived. Unarchive it to change its items.",
    lockBusy: "A courier booking is in progress. Try again in a minute.",
    lockUnknown: "Items on this order can't be changed now.",
  },
  bn: {
    lockShipped: "অর্ডারটি পাঠানো হয়ে গেছে, তাই পণ্য বদলানো যাবে না।",
    lockPartSent: "এই অর্ডারের কিছু অংশ পাঠানো হয়েছে, তাই কাস্টমার ও ঠিকানা বদলানো যাবে না।",
    lockUnfinished: "কাস্টমার এখনো এই চেকআউটের টাকা দেননি, তাই বদলানোর কিছু নেই। আগে এটি ক্যাশ অন ডেলিভারি হিসেবে নিন।",
    lockInvoice: "এই অর্ডারের ইনভয়েসে পণ্যগুলো লেখা আছে, তাই পণ্য বদলানো যাবে না। পণ্যের রিফান্ড দিন, অথবা আরও পণ্যের জন্য নতুন অর্ডার তৈরি করুন।",
    lockHeld: "আগের মোট টাকার জন্য কাস্টমারের কার্ডে টাকা আটকে রাখা আছে। পেমেন্ট কোম্পানিতে গিয়ে টাকা নিন বা ছেড়ে দিন, তারপর পণ্য বদলান।",
    lockRefunding: "এই অর্ডারের একটি রিফান্ড চলছে। শেষ হলে আবার চেষ্টা করুন।",
    lockTax: "এই অর্ডারের ট্যাক্স আবার হিসাব করা যায় না, তাই পণ্য বদলানো যাবে না। পণ্যের রিফান্ড দিন, অথবা আরও পণ্যের জন্য নতুন অর্ডার তৈরি করুন।",
    lockClosed: "অর্ডারটি বাতিল, ফেরত বা রিফান্ড হয়েছে, তাই পণ্য বদলানো যাবে না।",
    lockPaying: "কাস্টমার এখন এই অর্ডারের টাকা দিচ্ছেন। কয়েক মিনিট পরে আবার চেষ্টা করুন।",
    lockInventory: "পণ্য বদলানোর আগে এই অর্ডারের স্টক দেখে ঠিক করতে হবে।",
    lockArchived: "অর্ডারটি আর্কাইভ করা আছে। পণ্য বদলাতে আগে আনআর্কাইভ করুন।",
    lockBusy: "কুরিয়ার বুকিং চলছে। এক মিনিট পরে আবার চেষ্টা করুন।",
    lockUnknown: "এই অর্ডারের পণ্য এখন বদলানো যাবে না।",
  },
});

export type OrderEditLockMessageKey = keyof typeof orderEditLockMessages.en;

const LOCK_MESSAGE: Record<string, OrderEditLockMessageKey> = {
  shipped: "lockShipped",
  part_sent: "lockPartSent",
  unfinished: "lockUnfinished",
  invoice: "lockInvoice",
  held: "lockHeld",
  refunding: "lockRefunding",
  tax: "lockTax",
  closed: "lockClosed",
  paying: "lockPaying",
  inventory: "lockInventory",
  archived: "lockArchived",
  busy: "lockBusy",
};

/** The plain sentence for a server edit-lock reason code. */
export function editLockMessageKey(reason: string | null): OrderEditLockMessageKey {
  return (reason && LOCK_MESSAGE[reason]) || "lockUnknown";
}
