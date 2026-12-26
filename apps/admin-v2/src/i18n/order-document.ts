import { RETURNED_NOT_CHARGED_TEXT } from "@scalius/shared/order-summary-rows";
import { defineMessages } from "./index";

/** The words the order page and the printed invoice share. The invoice takes these and never the page's whole catalog. */
export const orderDocumentMessages = defineMessages({
  en: {
    backToOrders: "Back to orders",
    "items.unnamed": "Unnamed product",
    "summary.subtotal": "Subtotal",
    "summary.discount": "Discount",
    "summary.taxIncluded": "{label} (included)",
    "summary.total": "Total",
    "payment.refunded": "Refunded",
    "payment.returnedNotCharged": RETURNED_NOT_CHARGED_TEXT.en,
    "netTerms.terms": "Terms",
    "netTerms.netDays": "Net {days}",
    "netTerms.due": "Due",
    "summary.tax": "Tax",
    "items.returned": "{count} returned",
    "items.refunded": "{count} refunded",
    "items.alreadySent": "{count} already handed over",
    "delivery.free": "Free",
    "delivery.label": "Delivery",
    "delivery.method": "Delivery · {name}",
    "delivery.pickupMethod": "Pickup · {name}",
    "delivery.pickupLabel": "Pickup",
    "delivery.feeWaived": "Delivery fee waived.",
    "delivery.feeWaivedAmount": "{amount} delivery fee waived.",
  },
  bn: {
    backToOrders: "অর্ডারে ফিরে যান",
    "items.unnamed": "নামহীন পণ্য",
    "summary.subtotal": "সাবটোটাল",
    "summary.discount": "ডিসকাউন্ট",
    "summary.taxIncluded": "{label} (দামের মধ্যে)",
    "summary.total": "মোট",
    "payment.refunded": "রিফান্ড",
    "payment.returnedNotCharged": RETURNED_NOT_CHARGED_TEXT.bn,
    "netTerms.terms": "শর্ত",
    "netTerms.netDays": "{days} দিন",
    "netTerms.due": "পরিশোধের শেষ দিন",
    "summary.tax": "ট্যাক্স",
    "items.returned": "{count}টি ফেরত এসেছে",
    "items.refunded": "{count}টির টাকা ফেরত দেওয়া হয়েছে",
    "items.alreadySent": "{count}টি আগেই দেওয়া হয়েছে",
    "delivery.free": "ফ্রি",
    "delivery.label": "ডেলিভারি",
    "delivery.method": "ডেলিভারি · {name}",
    "delivery.pickupMethod": "পিকআপ · {name}",
    "delivery.pickupLabel": "পিকআপ",
    "delivery.feeWaived": "ডেলিভারি চার্জ মাফ।",
    "delivery.feeWaivedAmount": "{amount} ডেলিভারি চার্জ মাফ।",
  },
});

/** The store's default tax label is ours to translate; a merchant's own label is shown as typed. */
export function taxLabelText(label: string, t: (key: "summary.tax") => string): string {
  return label.trim().toLowerCase() === "tax" ? t("summary.tax") : label;
}
