// What an order's papers are printed from. Types alone, so that the dashboard's print page reads them too.
import type { AddOnTotalRow } from "@scalius/shared/add-on-totals";
import type { CashDuePlace } from "@scalius/shared/order-payment-methods";
import type { Letterhead } from "@scalius/shared/paper";
import type { CheckoutAttributeApp } from "@scalius/shared/plugins/checkout-attribute-text";

/**
 * How an invoice prints, kept from the day it was issued so that it is the same
 * paper every time: `invoice-v1` writes numbers and dates in the language of its
 * words ("15 Nov 2023"), `invoice-v2` as the pages the order was placed on do.
 */
export const INVOICE_RENDER_VERSION = "invoice-v2" as const;
export type InvoiceRenderVersion = "invoice-v1" | typeof INVOICE_RENDER_VERSION;

/** A buyer input frozen on the order line, as the invoice prints it. */
interface InvoiceLinePropertySnapshot {
  /** What the entry is, so a print writes the platform's words in its language (`presentLineEntry`); absent on older invoices. */
  key?: string;
  type?: string;
  value?: string;
  label: string;
  displayValue: string;
  /** Surcharge per unit, in minor units; 0 when free. */
  priceMinor: number;
}

export interface InvoiceOrderItemSnapshot {
  id: string;
  productId: string;
  variantId: string | null;
  quantity: number;
  price: number;
  productName: string | null;
  variantLabel: string | null;
  /** The names its buyer read, from schema version 9 (`order_items.buyer_text`): the buyer's copy prints them (`asBuyerReads`). */
  buyerText?: string;
  unitPriceMinor: number | null;
  lineSubtotalMinor: number | null;
  discountAmountMinor: number | null;
  taxableAmountMinor: number | null;
  taxAmountMinor: number | null;
  /** Units the customer sent back and the store received. */
  returnedQuantity?: number;
  /**
   * Buyer inputs (engraving, fit…), from schema version 2. Absent on lines
   * without inputs and on invoices issued before Wave A.
   */
  properties?: InvoiceLinePropertySnapshot[];
  /**
   * What the apps charged on the line (`BuyerLineAddOn`, minor units), from
   * schema version 7: the row's one place for them (its `properties` carry
   * none). Older snapshots kept them among `properties` as `_adjustment`.
   */
  addOns?: InvoiceLineAddOnSnapshot[];
}

/** One app add-on of an invoice line, as the buyer's row reads it. */
interface InvoiceLineAddOnSnapshot {
  appId: string | null;
  title: string;
  totalMinor: number;
  amountMinor: number | null;
  per: "unit" | "bundle";
}

/** Net terms frozen on the invoice: "Payment terms: 30 days, due 21 Nov 2026". */
interface InvoicePaymentTermsSnapshot {
  kind: "net";
  days: number;
  /** ISO 8601. */
  dueAt: string;
}

export interface InvoiceOrderSnapshot {
  id: string;
  /** "#1001"; absent on invoices issued before order numbers existed. */
  orderNumber?: number | null;
  version: number;
  customerName: string;
  customerPhone: string | null;
  customerEmail: string | null;
  customerId: string | null;
  shippingAddress: string | null;
  /** The rest of the address snapshot (0113); absent on invoices issued before it (Bangladesh addresses). */
  shippingAddressLine2?: string | null;
  shippingCountryCode?: string | null;
  shippingDependentLocality?: string | null;
  shippingLocality?: string | null;
  shippingAdminArea?: string | null;
  shippingPostalCode?: string | null;
  shippingCompany?: string | null;
  shippingName?: string | null;
  shippingPhone?: string | null;
  /** The billing snapshot (0119); absent on invoices issued before it (no billing address). */
  billingSameAsShipping?: boolean;
  billingName?: string | null;
  billingCompany?: string | null;
  billingAddress?: string | null;
  billingAddressLine2?: string | null;
  billingCountryCode?: string | null;
  billingDependentLocality?: string | null;
  billingLocality?: string | null;
  billingAdminArea?: string | null;
  billingPostalCode?: string | null;
  city: string | null;
  zone: string | null;
  area: string | null;
  cityName: string | null;
  zoneName: string | null;
  areaName: string | null;
  totalAmount: number;
  shippingCharge: number;
  discountAmount: number | null;
  currencyCode: string | null;
  currencyDecimalPlaces: number;
  subtotalAmountMinor: number | null;
  shippingAmountMinor: number | null;
  shippingMethodId: string | null;
  shippingMethodName: string | null;
  shippingMethodDescription: string | null;
  shippingMethodBaseAmountMinor: number | null;
  shippingFeeWaived: boolean | null;
  discountAmountMinor: number | null;
  taxAmountMinor: number;
  totalAmountMinor: number | null;
  taxLabel: string | null;
  pricesIncludeTax: boolean;
  status: string;
  paymentStatus: string | null;
  paymentMethod: string | null;
  fulfillmentStatus: string | null;
  paidAmount: number | null;
  balanceDue: number | null;
  /** Money given back so far (major units); a partial refund shows as a credit line. */
  refundedAmount?: number;
  /**
   * Each discount applied at checkout (major units): `amount` is everything it
   * saved, `shippingAmount` the part off delivery (shown on the delivery line).
   * Invoices issued before the split carry no `shippingAmount`.
   */
  discounts?: Array<{ name: string; code: string | null; kind?: string; amount: number; shippingAmount?: number }>;
  /**
   * The apps' add-ons as summary rows (`buyerOrderAddOnTotals`, from the
   * order's real lines against its subtotal; minor units, detail lines
   * included), from schema version 8: the invoice prints them after Subtotal,
   * as the receipt and the emails do. Absent: none, or an older invoice.
   */
  addOnRows?: AddOnTotalRow[];
  /** The charges apps added to the order (a cash fee, a gift box; minor units), each printed under its own title. Absent: none. */
  charges?: Array<{ title: string; amountMinor: number }>;
  /**
   * An invoice paid later (net terms): its days and due date (ISO 8601), as
   * placed. Null when the order is paid now; absent on invoices issued before
   * schema version 3. Whether it is overdue is live state, never printed.
   */
  paymentTerms?: InvoicePaymentTermsSnapshot | null;
  /**
   * The buyer was tax-exempt when the order was priced (no tax charged), with
   * their certificate or registration number. Null when not; absent on
   * invoices issued before schema version 4.
   */
  taxExemption?: { exemptionId: string | null } | null;
  /**
   * The apps' checkout answers the buyer gave (a delivery day and window) and
   * the words of the apps they belong to, so the invoice prints each under
   * its label in the invoice's language. Absent before schema version 6.
   */
  appAnswers?: Record<string, string>;
  attributeApps?: CheckoutAttributeApp[];
  createdAt: string | number;
  updatedAt: string | number;
  items: InvoiceOrderItemSnapshot[];
}

/** A parcel as the packing slip names it: its carrier's names, as a shipment has them, and the number the courier knows it by. */
interface InvoiceParcel {
  /** `manual` is the store's own rider, named by `courierName`. */
  providerType: string;
  providerName: string | null;
  courierName: string | null;
  number: string | null;
}

/** An order's money on the day its paper is printed, in minor units of its currency. */
export interface InvoicePaymentToday {
  status: string | null;
  /** What the store holds, less what it gave back. */
  paidMinor: number;
  /** What the buyer still owes (`orderDueMinor`). */
  dueMinor: number;
  /** Where that is paid in cash; null when it is not. */
  duePlace: CashDuePlace | null;
  /** The cash its rider takes, as a courier is told it (`cashAtDoorMinor`): on the packing slip and the parcel label. */
  collectMinor: number;
}

/** An order as its papers print it: the invoice, the packing slip and the parcel label. */
export interface OrderPaperDocument {
  status: "draft" | "issued";
  order: InvoiceOrderSnapshot;
  invoiceNumber: string | null;
  invoiceNum: number | null;
  businessInfo: Letterhead & { invoiceFooterText: string };
  issuedAt: number | null;
  contentHash: string | null;
  renderVersion: InvoiceRenderVersion;
  orderVersion: number;
  /**
   * Refunds made after this invoice was issued (major units). The issued
   * invoice itself never changes; this is printed under it as a credit.
   */
  refundedSinceIssue?: number;
  /** Items that came back before they were paid for (major units, live): no part of what the buyer pays. */
  returnedNotCharged?: number;
  /** What items that came back were paid for and is not given back yet. */
  returnedToRefund?: number;
  /** The order was cancelled or came back (live state, never frozen): the document says so, and that nothing is due. */
  orderClosedAs?: "cancelled" | "returned";
  /** What the order's money is today (live): an invoice says what is paid and what is due on the day it is printed. */
  payment?: InvoicePaymentToday;
  /** The theme's colour of today, for the line under the letterhead. */
  accent?: string | null;
  /** The buyer's note on the order, for the packing slip (live; an invoice does not print it). */
  deliveryNote?: string;
  /** Units refunded that never came back, by line (live): the packing slip leaves them out. */
  refundedUnits?: Array<{ itemId: string; quantity: number }>;
  /** Units an earlier parcel took, by line, while others are left to pack (live): the packing slip leaves them out. */
  sentUnits?: Array<{ itemId: string; quantity: number }>;
  /** Each line's SKU (live, never in the snapshot: an invoice does not print it). Absent for a line that has none. */
  skus?: Array<{ itemId: string; sku: string }>;
  /** The parcels that carry what the packing slip lists (live), never one called off. Absent while something is left to pack: that has none yet. */
  parcels?: InvoiceParcel[];
}
