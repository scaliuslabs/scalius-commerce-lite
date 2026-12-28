import type {
  DeliveryProviderRecord,
} from "~/lib/api-query-options/delivery";
import type { OrderShipmentDto } from "~/lib/api-query-options/orders";
import type { OrderOperationalReadState } from "@/lib/order-operational-read-state";
import type { OrderShipmentRecoveryReason } from "@scalius/core/modules/orders/browser";
import type { DeliveryMethodKind, FulfillmentRecordStatus, FulfillmentType } from "@scalius/shared/fulfilment";
import type { LineInputFieldType } from "@scalius/shared/line-properties";
import type { OrderCharge } from "@scalius/shared/order-charges";
import type { OrderChannel } from "@scalius/shared/order-channel";
import type { OrderAdminActions } from "@scalius/shared/order-admin-actions";
import type { RelatedObjectRecord } from "@scalius/shared/plugins/objects";

export type OrderTimestamp = Date | string | number;
type ShipmentMetadata = Record<string, unknown> | string | null;

export interface OrderItem {
  id: string;
  productId: string;
  variantId: string | null;
  quantity: number;
  price: number;
  productName: string | null;
  productImage: string | null;
  variantLabel: string | null;
  /** The line as its buyer read it, when the order was placed in another language. */
  buyerName?: string | null;
  /** How the line reaches the buyer, frozen when the order was placed. */
  fulfillmentType: FulfillmentType;
  /** Units handed over so far (sent, picked up, performed or delivered digitally). */
  fulfilledQuantity: number;
  /** Buyer inputs frozen on the line ("Engraving: Rahim"). */
  properties?: OrderLineProperty[];
  propertiesPriceMinor?: number;
  inventoryTracked?: boolean;
  unitPriceMinor?: number | null;
  lineSubtotalMinor?: number | null;
  discountAmountMinor?: number | null;
  taxableAmountMinor?: number | null;
  taxAmountMinor?: number | null;
  /** Units refunds took off the order, and units back whose money is owed. */
  refundedQuantity?: number;
  returnOwedQuantity?: number;
  /** What price reductions took off its units still on the order, and how many units they named. */
  loweredMinor?: number;
  loweredQuantity?: number;
  /** Units left to hand over: never one whose money went back. */
  fulfillableQuantity: number;
  /**
   * Other features' facts about the line, composed by the API (absent when
   * none has one). Each card reads and narrows only its own key.
   */
  extras?: OrderLineExtras;
}

interface OrderLineExtras {
  review?: unknown;
  downloads?: unknown;
  licenceKeys?: unknown;
  giftCards?: unknown;
  warranty?: unknown;
  /** The line's delivery message: facts only, never the text. */
  message?: unknown;
}

interface OrderLineProperty {
  key: string;
  type: LineInputFieldType;
  label: string;
  value: string;
  displayValue: string;
  /** Surcharge per unit, major units. */
  price: number;
  priceMinor: number;
}

interface OrderPickup {
  address: string | null;
  hours: string | null;
  readyAt: string | null;
}

/** One ledger fulfilment: a real hand-over of some units (voided ones stay listed). */
export interface OrderFulfillment {
  id: string;
  kind: FulfillmentType;
  createdAt: string | null;
  lines: Array<{ orderItemId: string; quantity: number }>;
  tracking: {
    shipmentId: string;
    courierName: string | null;
    trackingId: string | null;
    trackingUrl: string | null;
    status: string;
  } | null;
  status: FulfillmentRecordStatus;
  actorType: "admin" | "system";
  /** Cash taken at the counter or the service in the same action, major units. */
  cashCollected: number | null;
  voidedAt: OrderTimestamp | null;
  /** The server allows voiding it now (an own-rider parcel that came back). */
  canVoid?: boolean;
  /** Why it can't be voided: a code the dashboard words (`void.blocked.*`). */
  voidBlockedReason?: "voided" | "courier" | "delivered" | "order_not_confirmed" | null;
}

export interface OrderRefundAttempt {
  id: string;
  orderId: string;
  amount: number;
  currency: string;
  gateway: string;
  status: string;
  providerStatus: string | null;
  active: boolean;
  severity: "info" | "success" | "warning" | "danger";
  createdAt: OrderTimestamp | null;
  updatedAt: OrderTimestamp | null;
  nextProbeAt: OrderTimestamp | null;
  lastProbeAt: OrderTimestamp | null;
  refundedAt: OrderTimestamp | null;
  failedAt: OrderTimestamp | null;
  reason?: string;
  refundPaymentId?: string;
  sourcePaymentId?: string;
  sourceTransactionId?: string | null;
  refundReference?: string;
  providerRefundId?: string | null;
  providerCorrelationId?: string | null;
  allocationIndex?: number;
  allocationCount?: number;
  /** The order lines the refund was for (on its first payment). */
  lines?: Array<{ orderItemId: string; quantity: number }>;
  attempts?: number;
  lastError?: string | null;
  /** Its provider took it and is completing it: on its way, locking nothing on the order. */
  providerProcessing?: boolean;
  /** It locks the order's status, hand-over, courier and archive (its outcome is open). */
  locksOrder?: boolean;
}

interface ActiveRefundOperation {
  active: true;
  status: string;
  severity: "info" | "success" | "warning" | "danger";
  amount: number;
  currency: string;
  gateway: string;
  attemptCount: number;
  nextProbeAt: OrderTimestamp | null;
  lastProbeAt: OrderTimestamp | null;
  providerStatus: string | null;
  reason?: string | null;
  sourceTransactionId?: string | null;
  providerRefundId?: string | null;
  providerCorrelationId?: string | null;
  refundReference?: string | null;
  lastError?: string | null;
  /** Its provider took it and is completing it: on its way, locking nothing on the order. */
  providerProcessing?: boolean;
  /** It locks the order's status, hand-over, courier and archive (its outcome is open). */
  locksOrder?: boolean;
}

export interface ShipmentRecovery {
  state: "none" | "creating" | "needs_attention" | "failed";
  /** Stable code the dashboard words in its own language (see `shipmentRecoveryCopy`). */
  reason: OrderShipmentRecoveryReason;
  severity: "info" | "warning" | "danger";
  activeLock: boolean;
  shipmentId: string | null;
  status: string | null;
  providerType: string | null;
  canRefresh: boolean;
  canRetryCreate: boolean;
  canRepair: boolean;
  unknownOutcome?: boolean;
  /** Reason `courier_report`: the report staff apply or set aside. */
  courierReport?: HeldCourierReport | null;
  updatedAt: OrderTimestamp | null;
}

export type ClosedOrder = { orderStatus: string; returnedAmount: number; totalAmount: number; neverLeft: Array<{ orderItemId: string; quantity: number }>; takenIn: { at: OrderTimestamp | null; by: string | null } | null };

export interface HeldCourierReport {
  previousStatus: string;
  reportedStatus: string;
  rawStatus: string;
}

interface PaymentRecovery {
  state: "none" | "awaiting_payment" | "processing" | "needs_attention";
  gateway: string | null;
  paymentType: string | null;
  status: string | null;
  attempts: number;
  activeProcessing: boolean;
  staleProcessing: boolean;
  updatedAt: OrderTimestamp | null;
}

export interface OrderSupportRequest {
  id: string;
  orderId: string;
  customerId: string | null;
  type: "cancel_pre_shipment" | "return" | "refund";
  status: string;
  active: boolean;
  severity: "info" | "success" | "warning" | "danger";
  label: string;
  actionLabel: string;
  reason: string;
  /** What the buyer asked to send back (an open return request). */
  items?: Array<{ orderItemId: string; quantity: number }>;
  submittedAt: OrderTimestamp | null;
  resolvedAt: OrderTimestamp | null;
  createdAt: OrderTimestamp | null;
  updatedAt: OrderTimestamp | null;
}

export interface Order {
  relatedObjects?: RelatedObjectRecord[];
  /** Placed to be paid in cash at the door, or by a plan: only such an order's courier was told to collect money. */
  cashAtDoor?: boolean;
  /** An invoice's terms (pay later): due `dueAt`; null when the order is not paid by invoice. */
  paymentTerms?: { kind: "net"; days: number; dueAt: string; overdue: boolean } | null;
  attributes?: Record<string, string>;
  /** The words of the apps the answers belong to (`presentCheckoutAttributes`). */
  tags?: string[];
  attributeApps?: import("@scalius/shared/plugins/checkout-attribute-text").CheckoutAttributeApp[];
  id: string;
  version: number;
  customerName: string;
  /** Null for an order placed without a phone (a digital or service order). */
  customerPhone: string | null;
  customerEmail: string | null;
  /** A separate WhatsApp number; null means the phone. */
  customerWhatsapp?: string | null;
  /** The first street line ("" when nothing ships). */
  shippingAddress: string;
  /** The rest of the shipping snapshot (MARKETS-DESIGN D7); a Bangladesh order adds City/Thana/Area. */
  shippingAddressLine2?: string | null;
  shippingCountryCode?: string | null;
  shippingDependentLocality?: string | null;
  shippingLocality?: string | null;
  shippingAdminArea?: string | null;
  shippingPostalCode?: string | null;
  shippingCompany?: string | null;
  /** The recipient when not the contact (null: `customerName`, `customerPhone`). */
  shippingName?: string | null;
  shippingPhone?: string | null;
  /** Staff saved it although it breaks its country's rules. */
  shippingValidationSkipped?: boolean;
  /** The billing snapshot (migration 0119): the shipping address bills when `billingSameAsShipping`. */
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
  billingPhone?: string | null;
  billingValidationSkipped?: boolean;
  city: string;
  zone: string;
  area: string | null;
  notes: string | null;
  discountAmount: number | null;
  shippingCharge: number;
  status: string;
  createdAt: OrderTimestamp;
  updatedAt: OrderTimestamp;
  items: OrderItem[];
  totalAmount: number;
  /** The order's own currency: every amount on it is in this one. */
  currencyCode: string;
  /** A cancelled order that still holds its stock (a refund's cancel its location refused): why, and which SKUs. */
  stockHeld?: { reason: "location_short" | "stock_changed" | "refused"; skus: string[] } | null;
  /** Shop-currency amounts of an order paid in a market's own currency (MARKETS-DESIGN D3); null: same-currency. */
  moneyChain?: {
    shopCurrencyCode: string;
    rate: string;
    source: string;
    asOf: string | null;
    lockedUntil: string | null;
    subtotalShopAmount: number;
    shippingShopAmount: number;
    discountShopAmount: number;
    taxShopAmount: number;
    totalShopAmount: number;
  } | null;
  currencyDecimalPlaces: number;
  subtotalAmountMinor?: number | null;
  shippingAmountMinor?: number | null;
  shippingMethodId?: string | null;
  shippingMethodName?: string | null;
  shippingMethodDescription?: string | null;
  shippingMethodBaseAmountMinor?: number | null;
  shippingFeeWaived?: boolean | null;
  discountAmountMinor?: number | null;
  taxAmountMinor?: number | null;
  totalAmountMinor?: number | null;
  taxLabel?: string | null;
  pricesIncludeTax?: boolean | null;
  discounts: OrderDiscount[];
  /** The charges apps added to the order, each a row under its own title (absent on reads that predate them). */
  charges?: OrderCharge[];
  /** Apps' advisory risk checks (never acted on automatically); empty when none. */
  appRiskChecks: OrderAppRiskCheck[];
  /** Apps' holds for staff review, open ones first (absent on reads that predate holds). */
  holds?: OrderHold[];
  customerId: string | null;
  /** The customer record the order is filed under (a guest record, an account or a merchant-added customer). */
  customerRecord?: OrderCustomerRecord | null;
  /** The buyer's other orders in counts: this order, unpaid online checkouts and deleted orders aside. */
  buyerHistory?: { orders: number; delivered: number; cancelled: number; returnedToSender: number; open: number };
  cityName?: string;
  zoneName?: string;
  areaName?: string | null;
  shipments?: OrderShipment[];
  /** Some line ships, so the order has a delivery address. */
  requiresShipping?: boolean;
  /** The order's one delivery method; null when nothing physical was bought. */
  shippingMethodKind?: DeliveryMethodKind | null;
  pickup?: OrderPickup | null;
  pickupReadyAt?: OrderTimestamp | null;
  fulfillments?: OrderFulfillment[];
  /** The order's message thread (S4 mounts its card here). */
  conversation?: { id: string; unread: boolean } | null;
  deliveryProviders?: DeliveryProviderRecord[];
  operationalReads?: {
    shipments: OrderOperationalReadState;
    deliveryProviders: OrderOperationalReadState;
  };
  // Payment fields
  paymentMethod?: string | null;
  paymentStatus?: string | null;
  paidAmount?: number | null;
  balanceDue?: number | null;
  fulfillmentStatus?: string | null;
  inventoryPool?: string | null;
  refundAttempts?: OrderRefundAttempt[];
  activeRefundOperation?: ActiveRefundOperation | null;
  shipmentRecovery?: ShipmentRecovery;
  paymentRecovery?: PaymentRecovery;
  supportRequests?: OrderSupportRequest[];
  orderNumber: number | null;
  archivedAt: OrderTimestamp | null;
  /** Where the order came from (online store, dashboard, AI agent…); set once. */
  channel: OrderChannel;
  /** Where it came in within the channel: a preset (`facebook`, `walk_in`) or the merchant's own slug. */
  channelSource: string | null;
  /** What the link that brought a storefront buyer said: their own text. */
  visit?: { source: string | null; medium: string | null; campaign: string | null; referrer: string | null; ad: boolean } | null;
  /** What is owed for returned goods (the server's one count). */
  refundDue: number;
  /** The delivery the received returns' items were charged: suggested with their refund. */
  returnDeliveryShare?: number;
  /** All that goes back to the buyer, as Money to return says it. */
  moneyToReturn?: number;
  /** Of it, on top of `refundDue` and `overpaid`: a refund that did not go through, and that nobody decided anew. */
  failedRefund?: number;
  /** Held beyond what the order may keep: to give back beside `refundDue`. */
  overpaid?: number;
  /** Items that came back before they were paid for: no part of what the buyer pays. */
  returnedNotCharged?: number;
  refundedAmount: number;
  /** Money banks withdrew in disputes and kept (major units): the store's loss, never owed by the buyer. */
  disputedAmount?: number;
  /** A dispute the bank has not decided: nothing is lost yet. */
  disputeOpen?: boolean;
  editReadiness: {
    items: OrderEditState;
    details: OrderEditState;
  };
  /**
   * Where the order's stock leaves from: its own location or the store
   * default (`explicit` false). Absent on reads that predate locations.
   */
  fulfillmentLocation?: { id: string; name: string; explicit: boolean } | null;
  /** What staff may do to the order now, as the server lists it with every read. */
  actions?: OrderAdminActions;
}

export interface OrderCustomerRecord {
  id: string;
  name: string;
  kind: "account" | "guest" | "merchant";
  /** Null for a record without a phone (keyed by email). */
  phone: string | null;
}

/** A saving on the order: a promotion's, or one an app gave at checkout (`checkout.discounts`). */
export interface OrderDiscount {
  source: "promotion" | "app";
  /** The promotion behind it; null for an app's discount. */
  promotionId: string | null;
  /** The app that gave it; null for a promotion. */
  appId: string | null;
  appName: string | null;
  /** The promotion's title, or the app's title for its discount. */
  name: string;
  code: string | null;
  method: "automatic" | "code";
  kind: "buy_x_get_y" | "product" | "order" | "shipping";
  /** Everything the discount saved, items and delivery. */
  amount: number;
  /** The part off delivery, shown on the delivery line. */
  shippingAmount: number;
}

/** An app's risk assessment made after the order was placed (`ctx.orders.assessRisk`): advice only, nothing acts on it. */
export interface OrderAppRiskCheck {
  appId: string;
  appName: string;
  level: "low" | "medium" | "high";
  reasons: string[];
  /** When the app checked: an ISO string or unix seconds, like every order timestamp. */
  checkedAt: OrderTimestamp;
}

/**
 * An app's hold (`ctx.orders.hold`). While open (`releasedAt` null) the
 * order is not shipped, handed over or moved on; cancelling stays possible.
 * Staff release it, and the app never holds that order again.
 */
export interface OrderHold {
  id: string;
  appId: string;
  appName: string;
  /** The app's reasons, one per line. */
  reason: string;
  placedAt: OrderTimestamp;
  releasedAt: OrderTimestamp | null;
}

type OrderEditLockReason =
  | "shipped" | "part_sent" | "closed" | "paid" | "paying" | "online_payment" | "discount"
  | "history" | "inventory" | "archived" | "busy" | "unavailable";

interface OrderEditState {
  allowed: boolean;
  reason: OrderEditLockReason | null;
}

export interface OrderShipment {
  id: string;
  orderId: string;
  providerId: string | null;
  providerType: string | null;
  providerName?: string | null;
  externalId: string | null;
  trackingId: string | null;
  trackingUrl?: string | null;
  courierName?: string | null;
  status: string;
  rawStatus: string | null;
  note?: string | null;
  metadata?: ShipmentMetadata;
  shipmentAmount?: number | null;
  /** What the courier charges the store for the parcel. */
  courierCharge?: number | null;
  labelUrl?: string | null;
  isFinalShipment?: boolean | null;
  /** The courier has the parcel, since then (Unix seconds). */
  pickedUpAt?: number | null;
  /** The parcel, or the rest of a partly delivered one, is on its way back, since then (Unix seconds). */
  returningAt?: number | null;
  /** Of a parcel that waits for staff: where its courier says it is (null: it named no state), and what waits. */
  waiting?: OrderShipmentDto["waiting"];
  /** Its courier delivered it although the order was over, or staff have its items. */
  closedOrder?: ClosedOrder;
  createdAt: OrderTimestamp;
  updatedAt?: OrderTimestamp;
  lastChecked?: OrderTimestamp | null;
}
