// The words of an order's papers (the invoice, the packing slip, the parcel
// label: ./order-paper) in English and Bangla: a buyer's copy prints in the
// order's language, a staff copy in the staff member's.
import type { BuiltInOrderPaymentMethod, CashCollectionPoint, CashDuePlace } from "@scalius/shared/order-payment-methods";
import { CASH_PAYMENT_LABELS_EN, ORDER_PAYMENT_METHOD_LABELS_EN } from "@scalius/shared/order-payment-methods";
import { RETURNED_NOT_CHARGED_TEXT } from "@scalius/shared/order-summary-rows";
import type { PaperLanguage } from "@scalius/shared/paper";

export interface OrderPaperWords {
  invoice: string;
  packingSlip: string;
  parcelLabel: string;
  order: (number: string) => string;
  taxId: string;
  billTo: string;
  shipTo: string;
  customer: string;
  pickupPoint: string;
  payment: string;
  /** Cash, named for where it is paid (`cashCollectionPoint`). */
  cash: Readonly<Record<CashCollectionPoint, string>>;
  methods: Readonly<Record<BuiltInOrderPaymentMethod, string>>;
  paymentStatus: Readonly<Record<string, string>>;
  /** The order was cancelled or came back; nothing is due on it. */
  closed: Readonly<Record<"cancelled" | "returned", string>>;
  nothingDue: string;
  taxExempt: string;
  terms: (days: string) => string;
  item: string;
  qty: string;
  price: string;
  total: string;
  unnamed: string;
  returnedUnits: (count: string) => string;
  refundedUnits: (count: string) => string;
  sentUnits: (count: string) => string;
  subtotal: string;
  delivery: string;
  deliveryWith: (name: string) => string;
  pickup: string;
  pickupWith: (name: string) => string;
  free: string;
  /** The delivery fee before a discount took some or all of it. */
  was: (amount: string) => string;
  feeWaived: (amount: string) => string;
  discount: string;
  tax: string;
  taxIncluded: (label: string) => string;
  refunded: string;
  refundedSinceIssue: string;
  returnedNotCharged: string;
  returnedToRefund: string;
  totalAfterRefunds: string;
  paid: string;
  due: string;
  /** What is due in cash, by where it is handed over (`cashDuePlace`). */
  dueInCash: Readonly<Record<CashDuePlace, string>>;
  dueBy: (date: string) => string;
  toCollect: string;
  nothingToCollect: string;
  note: string;
  pieces: (count: string) => string;
  noSignature: string;
}

const EN: OrderPaperWords = {
  invoice: "Invoice",
  packingSlip: "Packing slip",
  parcelLabel: "Parcel label",
  order: (number) => `Order ${number}`,
  taxId: "TIN/BIN",
  billTo: "Bill to",
  shipTo: "Ship to",
  customer: "Customer",
  pickupPoint: "Pickup point",
  payment: "Payment",
  cash: CASH_PAYMENT_LABELS_EN,
  methods: ORDER_PAYMENT_METHOD_LABELS_EN,
  paymentStatus: { paid: "Paid", unpaid: "Unpaid", partial: "Partially paid", refunded: "Refunded", partially_refunded: "Partially refunded", failed: "Payment failed" },
  closed: { cancelled: "Order cancelled", returned: "Order returned" },
  nothingDue: "Nothing due",
  taxExempt: "Tax exempt",
  terms: (days) => `Payment terms: ${days} days`,
  item: "Item",
  qty: "Qty",
  price: "Price",
  total: "Total",
  unnamed: "Unnamed product",
  returnedUnits: (count) => `${count} returned`,
  refundedUnits: (count) => `${count} refunded`,
  sentUnits: (count) => `${count} already handed over`,
  subtotal: "Subtotal",
  delivery: "Delivery",
  deliveryWith: (name) => `Delivery · ${name}`,
  pickup: "Pickup",
  pickupWith: (name) => `Pickup · ${name}`,
  free: "Free",
  was: (amount) => `Was ${amount}`,
  feeWaived: (amount) => `${amount} delivery fee waived.`,
  discount: "Discount",
  tax: "Tax",
  taxIncluded: (label) => `${label} (included)`,
  refunded: "Refunded",
  refundedSinceIssue: "Refunded since issue",
  returnedNotCharged: RETURNED_NOT_CHARGED_TEXT.en,
  returnedToRefund: "Returned items, to be refunded",
  totalAfterRefunds: "Total after returns and refunds",
  paid: "Paid",
  due: "Due",
  dueInCash: { on_delivery: "Due on delivery", at_pickup: "Due at pickup", at_service: "Due on service" },
  dueBy: (date) => `Due by ${date}`,
  toCollect: "To collect",
  nothingToCollect: "Nothing to collect",
  note: "Note",
  pieces: (count) => `Items: ${count}`,
  noSignature: "Computer-generated invoice. No signature needed.",
};

const BN: OrderPaperWords = {
  invoice: "ইনভয়েস",
  packingSlip: "প্যাকিং স্লিপ",
  parcelLabel: "পার্সেল লেবেল",
  order: (number) => `অর্ডার ${number}`,
  taxId: "TIN/BIN",
  billTo: "বিল প্রাপক",
  shipTo: "যেখানে পাঠানো হবে",
  customer: "কাস্টমার",
  pickupPoint: "পিকআপ পয়েন্ট",
  payment: "পেমেন্ট",
  cash: { delivery: "ক্যাশ অন ডেলিভারি", pickup: "সংগ্রহের সময় পরিশোধ", service: "সেবার সময় পরিশোধ" },
  methods: { cod: "ক্যাশ অন ডেলিভারি", net_terms: "ইনভয়েস", manual: "রেকর্ড করা পেমেন্ট", gift_card: "গিফট কার্ড", none: "কিছু পরিশোধের নেই", stripe: "কার্ড (Stripe)" },
  paymentStatus: { paid: "পরিশোধিত", unpaid: "অপরিশোধিত", partial: "আংশিক পরিশোধিত", refunded: "টাকা ফেরত হয়েছে", partially_refunded: "আংশিক টাকা ফেরত হয়েছে", failed: "পেমেন্ট ব্যর্থ" },
  closed: { cancelled: "অর্ডার বাতিল হয়েছে", returned: "অর্ডার ফেরত এসেছে" },
  nothingDue: "কিছু দিতে হবে না",
  taxExempt: "করমুক্ত",
  terms: (days) => `শর্ত: ${days} দিনে পরিশোধ`,
  item: "পণ্য",
  qty: "পরিমাণ",
  price: "দাম",
  total: "মোট",
  unnamed: "নামহীন পণ্য",
  returnedUnits: (count) => `${count}টি ফেরত এসেছে`,
  refundedUnits: (count) => `${count}টির টাকা ফেরত দেওয়া হয়েছে`,
  sentUnits: (count) => `${count}টি আগেই দেওয়া হয়েছে`,
  subtotal: "সাবটোটাল",
  delivery: "ডেলিভারি",
  deliveryWith: (name) => `ডেলিভারি · ${name}`,
  pickup: "পিকআপ",
  pickupWith: (name) => `পিকআপ · ${name}`,
  free: "ফ্রি",
  was: (amount) => `আগে ছিল ${amount}`,
  feeWaived: (amount) => `${amount} ডেলিভারি চার্জ মাফ।`,
  discount: "ডিসকাউন্ট",
  tax: "ট্যাক্স",
  taxIncluded: (label) => `${label} (দামের মধ্যে)`,
  refunded: "রিফান্ড",
  refundedSinceIssue: "ইস্যুর পর রিফান্ড",
  returnedNotCharged: RETURNED_NOT_CHARGED_TEXT.bn,
  returnedToRefund: "ফেরত আসা পণ্য, টাকা ফেরত দেওয়া হবে",
  totalAfterRefunds: "পণ্য ও টাকা ফেরতের পর মোট",
  paid: "পরিশোধ হয়েছে",
  due: "বাকি",
  dueInCash: { on_delivery: "ডেলিভারির সময় দিতে হবে", at_pickup: "সংগ্রহের সময় দিতে হবে", at_service: "সেবার সময় দিতে হবে" },
  dueBy: (date) => `${date} তারিখের মধ্যে দিতে হবে`,
  toCollect: "আদায় করতে হবে",
  nothingToCollect: "কোনো টাকা আদায় করতে হবে না",
  note: "নোট",
  pieces: (count) => `পণ্য: ${count}টি`,
  noSignature: "কম্পিউটারে তৈরি ইনভয়েস। স্বাক্ষর লাগবে না।",
};

export const ORDER_PAPER_WORDS: Readonly<Record<PaperLanguage, OrderPaperWords>> = { en: EN, bn: BN };
