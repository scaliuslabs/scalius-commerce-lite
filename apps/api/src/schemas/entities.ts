// apps/api/src/schemas/entities.ts
// Zod schemas for domain entities used in API responses.
// Derived from the actual shapes returned by core service functions.
//
// Entity schemas define strict shapes for OpenAPI documentation and SDK type generation.

import { deliveryPromiseSchema } from "./delivery-promise";
import { MEDIA_GROUNDS } from "@scalius/shared/media-variants";
import { skuCustomsSchema } from "@scalius/shared/sku-customs";
import { localizedHandleFields } from "./translations";
import { z } from "@hono/zod-openapi";
import { orderBillingAddressShape } from "./billing-address";
import { orderChargeSchema } from "./storefront-discounts";
import { appOwnedField, protectedField as pii } from "./protected";
import { PRODUCT_CONDITION_VALUES } from "@scalius/shared/product-condition";
import { categoryStatusSchema } from "@scalius/shared/category-publication";
import { SHIPMENT_DOCUMENT_FAULTS, SHIPMENT_DOCUMENT_KINDS } from "@scalius/shared/shipment-documents";
import { SKU_WARRANTY_MODES } from "@scalius/core/modules/products";
import { ORDER_DETAILS_LOCKS, ORDER_ITEMS_LOCKS, ORDER_SHIPMENT_RECOVERY_REASONS } from "@scalius/core/modules/orders/browser";
import { ORDER_CHANNELS, ORDER_CHANNEL_SOURCE_MAX_LENGTH } from "@scalius/shared/order-channel";
import { GENERIC_ADMIN_ORDER_STATUS_TARGETS, ORDER_ACTION_BLOCKS, ORDER_NEXT_STEPS } from "@scalius/shared/order-admin-actions";
import {
  isoTimestampSchema,
  nullableIsoTimestampSchema,
  nullableTimestampSchema,
  optionalNullableTimestampSchema,
  optionalTimestampSchema,
  timestampSchema,
} from "./timestamps";
import {
  adminOrderFulfilmentSchema,
  customizationViewSchema,
  fulfillmentKindSchema,
  orderFulfilmentListShape,
  orderLineFulfilmentShape,
  unitsToHandOverSchema,
  orderPickupSchema,
} from "./order-lines";
import { buyerText } from "@scalius/shared/buyer-text";

// ─────────────────────────────────────────
// Products
// ─────────────────────────────────────────

/** What buyers pay for a product, as the storefront shows it. */
export const buyerPriceRangeSchema = z.object({
  from: z.number().openapi({ description: "The storefront's \"From\" price: the lowest price buyers can pay now." }),
  to: z.number().openapi({ description: "The highest price in the same buyer pool; equal to from for one price." }),
  compareAt: z.number().nullable().openapi({ description: "The undiscounted price of the \"From\" SKU when it is on sale." }),
}).nullable().openapi({ description: "Null when the product has no live SKU. Products with options sell at their variant prices, not the product price." });

/** Product summary — returned by listProducts (admin). */
export const productSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  price: z.number(),
  priceRange: buyerPriceRangeSchema,
  description: z.string().nullable(),
  isActive: z.boolean(),
  discountPercentage: z.number(),
  discountType: z.string(),
  discountAmount: z.number(),
  freeDelivery: z.boolean(),
  shippingProfileId: z.string().nullable(),
  aggregateRevision: z.number().int().min(1),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  category: z.object({ name: z.string().openapi({ description: "The category name; empty when the product has none." }) }),
  variantCount: z.number(),
  onHand: z.number().nullable().openapi({ description: "Tracked on-hand units across live SKUs; null when no SKU tracks quantity." }),
  available: z.number().nullable().openapi({ description: "Units the SKUs can still sell: on hand minus open orders, never below 0 per SKU, a bundle's from its items; null when nothing limits them." }),
  hasVariantDiscount: z.boolean().openapi({ description: "Some SKUs are on sale and others are not." }),
  hasStockHistory: z.boolean().openapi({ description: "Trash lists only: stock history blocks permanent delete." }),
  mediaCount: z.number(),
  primaryImage: z.string().nullable(),
  sku: z.string().optional(),
  salesChannelIds: z.array(z.string()).openapi({ description: "The sales channels the product is published to." }),
});

/** Ordered image/video association returned by product detail. */
const productMediaSchema = z.object({
  id: z.string(),
  mediaId: z.string(),
  kind: z.enum(["image", "video"]),
  url: z.string(),
  posterMediaId: z.string().nullable(),
  posterUrl: z.string().nullable(),
  altText: z.string(),
  contextualAltText: z.string().nullable().optional(),
  filename: z.string().openapi({ description: "The file's name in Files." }),
  caption: z.string().nullable(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  isPrimary: z.boolean(),
  sortOrder: z.number().int().nonnegative(),
  status: z.enum(["ready", "trashed"]),
});

/** Product variant — returned by variant CRUD endpoints. */
export const selectedProductOptionSchema = z.object({
  optionDefinitionId: z.string(),
  optionValueId: z.string(),
  name: z.string(),
  value: z.string(),
  position: z.number().int(),
  valuePosition: z.number().int(),
  standardMapping: z.enum(["size", "color", "material", "pattern", "none"]),
});

/** An option value's swatch: its colour and/or its image from Files (`imageUrl` null while that file is not shown). */
export const productOptionValueSwatchSchema = z.object({
  color: z.string().nullable().openapi({ description: "`#rrggbb`, lowercase; null without a colour." }),
  mediaId: z.string().nullable().openapi({ description: "The swatch image's file in Files; null without one." }),
  imageUrl: z.string().nullable().openapi({ description: "The swatch image's published URL; null without one, or while its file is uploading or being deleted." }),
}).openapi("ProductOptionValueSwatch");

const productOptionDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  position: z.number().int(),
  standardMapping: z.enum(["size", "color", "material", "pattern", "none"]),
  values: z.array(
    z.object({
      id: z.string(),
      value: z.string(),
      position: z.number().int(),
      swatch: z.union([productOptionValueSwatchSchema, z.null()]).openapi({ description: "The value's swatch for a swatch picker; null without one." }),
    }),
  ),
});

export const productVariantSchema = z.object({
  id: z.string(),
  productId: z.string(),
  optionCombinationKey: z.string().nullable(),
  imageId: z.string().nullable(),
  selectedOptions: z.array(selectedProductOptionSchema).optional(),
  weight: z.number().nullable(),
  sku: z.string(),
  price: z.number(),
  /** Unit cost ("cost per item") in major units; null when not set. Staff-only (0109). */
  cost: z.number().nullable().optional(),
  stock: z.number(),
  reservedStock: z.number(),
  preorderStock: z.number().optional(),
  isDefault: z.boolean().optional(),
  trackInventory: z.boolean().optional(),
  lowStockThreshold: z.number().nullable().optional(),
  allowPreorder: z.boolean().optional(),
  preorderDate: optionalNullableTimestampSchema,
  preorderMessage: z.string().nullable().optional(),
  allowBackorder: z.boolean().optional(),
  backorderLimit: z.number().optional(),
  discountPercentage: z.number().nullable().optional(),
  discountType: z.string().nullable().optional(),
  discountAmount: z.number().nullable().optional(),
  barcode: z.string().nullable().optional(),
  barcodeType: z.string().nullable().optional(),
  /** physical (shipped or picked up), digital, or service (performed, no delivery). */
  fulfillmentKind: fulfillmentKindSchema.optional(),
  /** inherit (the product's warranty), policy (warrantyPolicyId) or none. */
  warrantyMode: z.enum(SKU_WARRANTY_MODES).optional(),
  /** The SKU's own warranty policy (wrp_…), exactly when warrantyMode is policy. */
  warrantyPolicyId: z.string().nullable().optional(),
  createdAt: optionalTimestampSchema,
  updatedAt: optionalTimestampSchema,
  deletedAt: optionalNullableTimestampSchema,
  stockVersion: z.number().optional(),
  version: z.number().optional(),
  /** What customs asks about it; null when the merchant gave nothing. */
  customs: skuCustomsSchema.nullable().optional(),
});

/** Product variant returned by aggregate-mutating variant endpoints. */
export const productVariantMutationSchema = productVariantSchema.extend({
  aggregateRevision: z.number().int().min(1),
});

/** Rich content block for product detail. */
const productRichContentSchema = z.object({
  id: z.string(),
  title: z.string(),
  content: z.string(),
  sortOrder: z.number(),
});

/** Product attribute value. */
const productAttributeValueSchema = z.object({
  attributeId: z.string(),
  value: z.string(),
});

/** Product detail — returned by getProductDetails (admin). */
export const productDetailSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  price: z.number(),
  categoryId: z.string().nullable(),
  /** The product's brand (brd_…), or null. */
  brandId: z.string().nullable(),
  /** The brand's name, or null without a brand. */
  brandName: z.string().nullable(),
  metaTitle: z.string().nullable(),
  metaDescription: z.string().nullable(),
  canonicalPath: z.string().nullable(),
  isActive: z.boolean(),
  noIndex: z.boolean(),
  excludeFromSitemap: z.boolean(),
  salesChannelIds: z.array(z.string()).openapi({ description: "The sales channels the product is published to (MARKETS-DESIGN D6); change them with dashboard.products.publications_set." }),
  productCondition: z.enum(PRODUCT_CONDITION_VALUES).nullable(),
  options: z.array(productOptionDefinitionSchema),
  aggregateRevision: z.number().int().min(1),
  discountPercentage: z.number().nullable(),
  discountType: z.enum(["percentage", "flat"]).nullable(),
  discountAmount: z.number().nullable(),
  freeDelivery: z.boolean(),
  /** The product's shipping profile; null is the default profile. */
  shippingProfileId: z.string().nullable(),
  /** Gift-card product: every SKU is a denomination (Wave B). */
  isGiftCard: z.boolean(),
  /** Buyer inputs asked on the product page; null when none. */
  customizationSchema: customizationViewSchema.nullable(),
  /** The saved buyer-input schema does not validate; checkout refuses the product until it is fixed. */
  customizationSchemaInvalid: z.boolean(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  deletedAt: nullableTimestampSchema,
  category: z.object({ name: z.string().nullable() }).nullable(),
  variants: z.array(productVariantSchema),
  media: z.array(productMediaSchema),
  additionalInfo: z.array(productRichContentSchema),
  attributes: z.array(productAttributeValueSchema),
});

/** Product stats — returned by getProductStats (admin). */
export const productStatsSchema = z.object({
  totalProducts: z.number(),
  activeProducts: z.number(),
  productsWithImages: z.number(),
  categoriesCount: z.number(),
});

// ─────────────────────────────────────────
// Orders
// ─────────────────────────────────────────

/** Shipment summary attached to order list items. */
const orderShipmentSummarySchema = z.object({
  id: z.string(),
  providerId: z.string().nullable(),
  providerType: z.string().nullable(),
  providerName: z.string().nullable(),
  status: z.string(),
  rawStatus: z.string().nullable(),
  externalId: z.string().nullable(),
  trackingId: z.string().nullable(),
  lastChecked: nullableTimestampSchema,
  updatedAt: timestampSchema,
  createdAt: timestampSchema,
});

const orderPaymentRecoverySchema = z.object({
  state: z.enum(["none", "awaiting_payment", "processing", "needs_attention"]),
  label: z.string(),
  message: z.string().nullable(),
  gateway: z.string().nullable(),
  paymentType: z.string().nullable(),
  status: z.string().nullable(),
  attempts: z.number(),
  activeProcessing: z.boolean(),
  staleProcessing: z.boolean(),
  updatedAt: nullableTimestampSchema,
});

const orderShipmentRecoverySchema = z.object({
  state: z.enum(["none", "creating", "needs_attention", "failed"]),
  reason: z.enum(ORDER_SHIPMENT_RECOVERY_REASONS),
  severity: z.enum(["info", "warning", "danger"]),
  activeLock: z.boolean(),
  label: z.string(),
  message: z.string().nullable(),
  shipmentId: z.string().nullable(),
  status: z.string().nullable(),
  providerType: z.string().nullable(),
  canRefresh: z.boolean(),
  canRetryCreate: z.boolean(),
  canRepair: z.boolean(),
  unknownOutcome: z.boolean(),
  /** Reason `courier_report`: the report staff apply or set aside. */
  courierReport: z.object({ previousStatus: z.string(), reportedStatus: z.string(), rawStatus: z.string() }).nullable().optional(),
  updatedAt: nullableTimestampSchema,
});

const orderListActiveRefundOperationSchema = z.object({
  active: z.literal(true),
  status: z.string(),
  severity: z.enum(["info", "success", "warning", "danger"]),
  label: z.string(),
  message: z.string(),
  amount: z.number(),
  currency: z.string(),
  gateway: z.string(),
  attemptCount: z.number(),
  nextProbeAt: nullableTimestampSchema,
  lastProbeAt: nullableTimestampSchema,
  providerStatus: z.string().nullable(),
  providerProcessing: z.boolean().optional().openapi({
    description: "The provider is completing the refund; only another refund or a dispute's settling waits for it.",
  }),
  locksOrder: z.boolean().optional().openapi({
    description: "Holds the order's status, fulfilment, booking and archive: its outcome is open or being recorded.",
  }),
});

const editState = <const Reasons extends readonly [string, ...string[]]>(reasons: Reasons) => z.object({ allowed: z.boolean(), reason: z.enum(reasons).nullable() });

/** What can still change: items until nothing is left to send, contact and address until anything is sent. */
export const orderEditReadinessSchema = z.object({
  items: editState(ORDER_ITEMS_LOCKS),
  details: editState(ORDER_DETAILS_LOCKS),
});

const orderActionStateSchema = z.object({
  available: z.boolean(),
  reason: z.enum(ORDER_ACTION_BLOCKS).nullable().openapi({
    description: "Why it can't be done now; null when it can. on_hold is an app's hold (cancelling stays possible), status means not from this status, handed_over that goods went out, payment_unsettled that a payment is still being processed. The commands accept exactly the actions listed as available.",
  }),
  // Named: an order lists a dozen of these, and the shape is stated once.
}).openapi("OrderActionState");

/** What staff may do to the order now, by the rules its commands refuse by. */
const orderAdminActionsSchema = z.object({
  moves: z.array(orderActionStateSchema.extend({ status: z.enum(GENERIC_ADMIN_ORDER_STATUS_TARGETS) })).openapi({
    description: "The statuses `PUT /{id}/status` can set from here, in menu order, each available or blocked with its reason. Shipped, delivered, returned and refunded come from their own actions.",
  }),
  handOver: orderActionStateSchema.openapi({ description: "Handing units over: `POST /{id}/fulfillments` (send, pickup, service done)." }),
  send: orderActionStateSchema.openapi({ description: "Sending the ship lines left: `POST /{id}/fulfillments` with `kind: ship`, a courier booking, or the bulk Mark as sent and Book courier." }),
  deliver: orderActionStateSchema.openapi({ description: "`POST /{id}/mark-delivered`." }),
  pickupReady: orderActionStateSchema.openapi({ description: "`POST /{id}/pickup-ready`: tell the buyer a pickup order is ready to collect." }),
  cod: z.object({
    start: orderActionStateSchema,
    collect: orderActionStateSchema,
    fail: orderActionStateSchema,
    collectInBulk: orderActionStateSchema,
  }).openapi({ description: "`POST /{id}/cod` actions: start (an unpaid online order becomes cash on delivery), collected, failed. collectInBulk: `POST /bulk-cod-collect` takes it, at the whole amount due." }),
  refund: orderActionStateSchema.openapi({ description: "`POST /{id}/refund`." }),
  next: z.enum(ORDER_NEXT_STEPS).nullable().openapi({
    description: "The one next step the order page offers: review_cancellation, count_returned (say how much of a partly delivered parcel came back), confirm, send_rest, ship, mark_ready_for_pickup, mark_picked_up, mark_service_done, collect_cash, mark_delivered; null when nothing is waiting on staff (or a hold is).",
  }),
}).openapi("OrderAdminActions");

const orderListFactsShape = {
  orderNumber: z.number().int().nullable().openapi({ description: "Sequential store order number, shown as #1001." }),
  archivedAt: nullableTimestampSchema,
  channel: z.enum(ORDER_CHANNELS).openapi({
    description: "Where the order came from: online_store, admin (staff), pos, agent (a buyer's AI agent) or app.",
  }),
  channelSource: z.string().max(ORDER_CHANNEL_SOURCE_MAX_LENGTH).nullable().openapi({
    description: "Where in the channel, a lowercase slug: facebook, whatsapp, phone, walk_in, the merchant's own label, or an app id.",
  }),
  salesChannelId: z.string().openapi({
    description: "The sales channel the order sold from: sc_online_store, sc_agents, or a channel staff picked.",
  }),
  openRequestType: z.enum(["cancel_pre_shipment", "return", "refund"]).nullable(),
  onHold: z.boolean().openapi({ description: "An app's hold for staff review is open: the order is not shipped or moved on until staff release it." }),
  cod: z.object({ status: z.string(), deliveryAttempts: z.number().int() }).nullable(),
  refundDue: z.number().openapi({ description: "Owed for returned goods." }),
  moneyToReturn: z.number().optional().openapi({ description: "All to give back; in lists, on view=money_to_return only." }),
  refundedAmount: z.number(),
  disputedAmount: z.number().openapi({ description: "Money banks withdrew in disputes and kept: never a balance the buyer owes." }),
  disputeOpen: z.boolean().openapi({ description: "A dispute on the order is still open: the bank has not decided, so nothing is lost yet." }),
  ...orderFulfilmentListShape,
  actions: orderAdminActionsSchema,
};

/**
 * An order's shipping-address snapshot as a buyer sees it (MARKETS-DESIGN
 * D7): canonical fields beside Bangladesh's City/Thana/Area adapter.
 * `shippingAddress` is the first street line; every field is null when
 * nothing ships.
 */
export const buyerOrderShippingAddressShape = {
  shippingAddress: pii("address", z.string().nullable()),
  shippingAddressLine2: pii("address", z.string().nullable()),
  /** ISO 3166-1 alpha-2; it decided the order's market. */
  shippingCountryCode: z.string().nullable(),
  shippingDependentLocality: pii("address", z.string().nullable()),
  shippingLocality: buyerText(z.string().nullable()),
  shippingAdminArea: buyerText(z.string().nullable()),
  shippingPostalCode: buyerText(z.string().nullable()),
  shippingCompany: pii("address", z.string().nullable()),
  /** The recipient when not the order contact (null: `customerName`). */
  shippingName: pii("name", z.string().nullable()),
  /** The recipient's phone (E.164) when not the contact's (null: `customerPhone`). */
  shippingPhone: pii("phone", z.string().nullable()),
  /** Bangladesh adapter: delivery location ids and names. */
  city: z.string().nullable(),
  zone: z.string().nullable(),
  area: z.string().nullable(),
  cityName: z.string().nullable(),
  zoneName: z.string().nullable(),
  areaName: z.string().nullable(),
};

/** The snapshot as staff see it: with the skipped-rules flag. */
export const orderShippingAddressShape = {
  ...buyerOrderShippingAddressShape,
  /** Staff saved it although it breaks its country's rules. */
  shippingValidationSkipped: z.boolean(),
};

/** One address of a customer's address book (MARKETS-DESIGN D7). */
export const customerAddressSchema = z.object({
  id: z.string(),
  customerId: z.string(),
  isDefault: z.boolean(),
  /** The default billing address (none: the default address bills too). */
  isDefaultBilling: z.boolean(),
  /** ISO 3166-1 alpha-2. */
  countryCode: z.string(),
  /** The recipient when not the customer (null: the customer's name). */
  name: pii("name", z.string().nullable()),
  company: pii("address", z.string().nullable()),
  line1: pii("address", z.string().nullable()),
  line2: pii("address", z.string().nullable()),
  dependentLocality: pii("address", z.string().nullable()),
  locality: buyerText(z.string().nullable()),
  adminArea: buyerText(z.string().nullable()),
  postalCode: buyerText(z.string().nullable()),
  /** E.164 (null: the customer's phone, or one that could not be read). */
  phone: pii("phone", z.string().nullable()),
  /** What was typed for the phone. */
  phoneRaw: pii("phone", z.string().nullable()),
  /** Bangladesh adapter: delivery location ids and names. */
  city: z.string().nullable(),
  zone: z.string().nullable(),
  area: z.string().nullable(),
  cityName: z.string().nullable(),
  zoneName: z.string().nullable(),
  areaName: z.string().nullable(),
  /** Saved by staff although it breaks its country's rules. */
  validationSkipped: z.boolean(),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
});

/**
 * How the buyer pays. Cash (`cod`) is named for where it is paid, as the
 * buyer saw it: on delivery, at pickup, or on service (`cashCollectionPoint`).
 */
const orderPaymentMethodSchema = z.string().nullable().openapi({
  description: "How the buyer pays: `cod`, cash at the door, at pickup or on service; `net_terms`, an invoice paid later; `manual`, paid to the store; `gift_card`; `stripe`; or an app's `<plugin id>:<provider id>`.",
});

/** Order summary — returned by listOrders (admin). */
export const orderSummarySchema = z.object({
  id: z.string(),
  customerName: pii("name", z.string()),
  customerPhone: pii("phone", z.string().nullable().openapi({ description: "E.164; null for an order placed without a phone (only digital or service lines, Customer accounts opt-in)." })),
  customerEmail: pii("email", z.string().nullable()),
  customerId: z.string().nullable(),
  totalAmount: z.number(),
  /** The order's currency: its market's (MARKETS-DESIGN step 6). Its amounts are in it. */
  currencyCode: z.string(),
  shippingCharge: z.number(),
  discountAmount: z.number(),
  status: z.string(),
  paymentStatus: z.string().nullable(),
  paidAmount: z.number(),
  balanceDue: z.number().openapi({ description: "What the order still owes. Never the total less what was paid: items that came back and money let off are not owed." }),
  paymentMethod: orderPaymentMethodSchema,
  fulfillmentStatus: z.string().nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  version: z.number().int().min(1),
  /** The shipping country (ISO 3166-1 alpha-2); null when nothing ships. */
  shippingCountryCode: z.string().nullable(),
  shippingLocality: buyerText(z.string().nullable()),
  city: z.string().nullable(),
  zone: z.string().nullable(),
  area: z.string().nullable(),
  cityName: z.string().nullable(),
  zoneName: z.string().nullable(),
  areaName: z.string().nullable(),
  itemCount: z.number(),
  totalQuantity: z.number(),
  buyerUnpaidReturns: z.number().int().optional().openapi({ description: "Cash parcels of the buyer's other orders that came back unpaid; in lists." }),
  latestShipment: orderShipmentSummarySchema.extend({ courierName: z.string().optional() }).nullable(),
  shipmentRecovery: orderShipmentRecoverySchema,
  paymentRecovery: orderPaymentRecoverySchema,
  activeRefundOperation: orderListActiveRefundOperationSchema.nullable(),
  ...orderListFactsShape,
});

/** Order item — returned inside order detail. */
export const orderItemSchema = z.object({
  ...orderLineFulfilmentShape,
  id: z.string(),
  productId: z.string(),
  variantId: z.string().nullable(),
  quantity: z.number(),
  price: z.number(),
  productName: z.string().nullable(),
  productImage: z.string().nullable(),
  variantLabel: z.string().nullable(),
  buyerName: z.string().nullable().openapi({ description: "The line as its buyer read it (\"Blaue Decke (Blau / L)\"), when the order was placed in another language; null where that is the merchant's name." }),
  inventoryTracked: z.boolean(),
  unitPriceMinor: z.number().int().nullable(),
  lineSubtotalMinor: z.number().int().nullable(),
  discountAmountMinor: z.number().int().nullable(),
  taxableAmountMinor: z.number().int().nullable(),
  taxAmountMinor: z.number().int(),
  /** Units refunds took off the order: named by one that did not fail and gave back what they cost the buyer. */
  refundedQuantity: z.number().int().optional(),
  returnOwedQuantity: z.number().int().optional().openapi({ description: "Returned units whose money is owed." }),
  loweredMinor: z.number().int().optional().openapi({ description: "Price reductions of loweredQuantity of its units." }),
  loweredQuantity: z.number().int().optional(),
  fulfillableQuantity: unitsToHandOverSchema,
});

export const orderRefundAttemptSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  amount: z.number(),
  currency: z.string(),
  gateway: z.string(),
  status: z.string(),
  providerStatus: z.string().nullable(),
  active: z.boolean(),
  severity: z.enum(["info", "success", "warning", "danger"]),
  label: z.string(),
  message: z.string(),
  createdAt: nullableTimestampSchema,
  updatedAt: nullableTimestampSchema,
  nextProbeAt: nullableTimestampSchema,
  lastProbeAt: nullableTimestampSchema,
  refundedAt: nullableTimestampSchema,
  failedAt: nullableTimestampSchema,
  providerProcessing: z.boolean().optional().openapi({
    description: "The provider is completing the refund; only another refund or a dispute's settling waits for it.",
  }),
  locksOrder: z.boolean().optional().openapi({
    description: "Holds the order's status, fulfilment, booking and archive: its outcome is open or being recorded.",
  }),
  reason: z.string().optional(),
  /** The order lines the refund was for, on its first payment; none for a refund that names no lines. */
  lines: z.array(z.object({ orderItemId: z.string(), quantity: z.number().int() })).optional(),
  refundPaymentId: z.string().optional(),
  sourcePaymentId: z.string().optional(),
  sourceTransactionId: z.string().nullable().optional(),
  refundReference: z.string().optional(),
  providerRefundId: z.string().nullable().optional(),
  providerCorrelationId: z.string().nullable().optional(),
  allocationIndex: z.number().optional(),
  allocationCount: z.number().optional(),
  attempts: z.number().optional(),
  lastError: z.string().nullable().optional(),
}).openapi("OrderRefundAttempt");

export const activeRefundOperationSchema = z.object({
  active: z.literal(true),
  status: z.string(),
  severity: z.enum(["info", "success", "warning", "danger"]),
  label: z.string(),
  message: z.string(),
  amount: z.number(),
  currency: z.string(),
  gateway: z.string(),
  attemptCount: z.number(),
  nextProbeAt: nullableTimestampSchema,
  lastProbeAt: nullableTimestampSchema,
  providerStatus: z.string().nullable(),
  providerProcessing: z.boolean().optional().openapi({
    description: "The provider is completing the refund; only another refund or a dispute's settling waits for it.",
  }),
  locksOrder: z.boolean().optional().openapi({
    description: "Holds the order's status, fulfilment, booking and archive: its outcome is open or being recorded.",
  }),
  reason: z.string().nullable().optional(),
  sourceTransactionId: z.string().nullable().optional(),
  providerRefundId: z.string().nullable().optional(),
  providerCorrelationId: z.string().nullable().optional(),
  refundReference: z.string().nullable().optional(),
  lastError: z.string().nullable().optional(),
});

export const orderSupportRequestSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  customerId: z.string().nullable(),
  type: z.enum(["cancel_pre_shipment", "return", "refund"]),
  status: z.string(),
  active: z.boolean(),
  severity: z.enum(["info", "success", "warning", "danger"]),
  label: z.string(),
  actionLabel: z.string(),
  reason: buyerText(z.string()),
  returnId: z.string().nullable(),
  items: z.array(z.object({ orderItemId: z.string(), quantity: z.number().int() })).optional(),
  submittedAt: nullableTimestampSchema,
  resolvedAt: nullableTimestampSchema,
  createdAt: nullableTimestampSchema,
  updatedAt: nullableTimestampSchema,
});

/** Order detail — returned by getOrderDetails (admin). */
export const orderDetailSchema = z.object({
  id: z.string(),
  customerName: pii("name", z.string()),
  customerPhone: pii("phone", z.string().nullable().openapi({ description: "E.164; null for an order placed without a phone." })),
  customerEmail: pii("email", z.string().nullable()),
  /** A separate WhatsApp number when Customer accounts collects one; null means the phone. */
  customerWhatsapp: pii("phone", z.string().nullable()),
  customerId: z.string().nullable(),
  /** The customer record the order is filed under; its title can differ from the order's own name. */
  customerRecord: z.object({
    id: z.string(),
    name: pii("name", z.string()),
    phone: pii("phone", z.string().nullable()),
    kind: z.enum(["account", "guest", "merchant"]),
  }).nullable(),
  buyerHistory: z.object({
    orders: z.number().int(),
    delivered: z.number().int(),
    cancelled: z.number().int(),
    returnedToSender: z.number().int(),
    open: z.number().int(),
  }).optional(),
  totalAmount: z.number(),
  shippingCharge: z.number(),
  discountAmount: z.number(),
  currencyCode: z.string(),
  currencyDecimalPlaces: z.number().int(),
  cashAtDoor: z.boolean().optional().openapi({ description: "To be paid at the door or by a plan: a courier may collect its balance." }),
  /** An invoice's terms (pay later): due `dueAt`, `overdue` once it passes with money due. Null when not paid by invoice. */
  paymentTerms: z.object({
    kind: z.literal("net"),
    days: z.number().int(),
    dueAt: z.string().openapi({ format: "date-time" }),
    overdue: z.boolean(),
  }).nullable(),
  /**
   * The order's money chain when the buyer paid in a market's own currency
   * (MARKETS-DESIGN D3, step 6): its shop-currency amounts at the locked
   * rate, shown beside the presentment amounts. Null: same-currency.
   */
  /** A cancelled order that still holds its stock (a refund's cancel its location refused): staff put it back by setting the status to cancelled again. Null otherwise. */
  stockHeld: z.object({
    reason: z.enum(["location_short", "stock_changed", "refused"]),
    skus: z.array(z.string()),
  }).nullable().optional(),
  /** The newest line of the order's timeline: it moves with every note and event, also one that leaves the order's version alone. */
  latestEventId: z.string().nullable().optional(),
  moneyChain: z.object({
    shopCurrencyCode: z.string(),
    rate: z.string().openapi({ description: "Shop currency per order currency." }),
    source: z.string(),
    asOf: z.string().nullable().openapi({ format: "date-time" }),
    lockedUntil: z.string().nullable().openapi({ format: "date-time" }),
    subtotalShopAmount: z.number(),
    shippingShopAmount: z.number(),
    discountShopAmount: z.number(),
    taxShopAmount: z.number(),
    totalShopAmount: z.number(),
  }).nullable().optional(),
  subtotalAmountMinor: z.number().int().nullable(),
  shippingAmountMinor: z.number().int().nullable(),
  shippingMethodId: z.string().nullable(),
  shippingMethodName: z.string().nullable(),
  shippingMethodDescription: z.string().nullable(),
  /** The delivery days promised when the order got its delivery method; null when none were. */
  expectedDelivery: deliveryPromiseSchema.nullable(),
  shippingMethodBaseAmountMinor: z.number().int().nullable(),
  shippingFeeWaived: z.boolean().nullable(),
  discountAmountMinor: z.number().int().nullable(),
  taxAmountMinor: z.number().int(),
  totalAmountMinor: z.number().int().nullable(),
  taxLabel: z.string().nullable(),
  pricesIncludeTax: z.boolean(),
  /** The charges apps added to the order (a cash fee, a gift box), each a row under its own title. */
  charges: z.array(orderChargeSchema),
  discounts: z.array(z.object({
    /** `app`: a discount an installed app gave at checkout (after the store's own). */
    source: z.enum(["promotion", "app"]),
    /** Null for an app's discount. */
    promotionId: z.string().nullable(),
    /** The app that gave the discount; null for the store's own. */
    appId: z.string().nullable(),
    appName: z.string().nullable(),
    name: z.string(),
    code: z.string().nullable(),
    method: z.enum(["automatic", "code"]),
    /** The discount's main effect; delivery savings are in `shippingAmount` whatever the kind. */
    kind: z.enum(["buy_x_get_y", "product", "order", "shipping"]),
    /** Everything this discount saved (items and delivery). */
    amount: z.number(),
    /** The part off delivery: show it on the delivery line ("Free", fee struck through). */
    shippingAmount: z.number(),
  })),
  /** Apps' advisory risk checks (`ctx.orders.assessRisk`), newest first. Advice only: nothing acts on them. */
  appRiskChecks: z.array(z.object({
    appId: z.string(),
    appName: z.string(),
    level: z.enum(["low", "medium", "high"]),
    reasons: z.array(z.string()),
    checkedAt: timestampSchema,
  })),
  /**
   * Apps' holds for staff review (`ctx.orders.hold`), open ones first.
   * While one is open the order is not shipped, handed over or moved on
   * (cancelling stays possible); staff release it.
   */
  holds: z.array(z.object({
    id: z.string(),
    appId: z.string(),
    appName: z.string(),
    reason: z.string(),
    placedAt: timestampSchema,
    releasedAt: timestampSchema.nullable(),
  })),
  status: z.string(),
  paymentStatus: z.string().nullable(),
  paymentMethod: orderPaymentMethodSchema,
  fulfillmentStatus: z.string().nullable(),
  notes: buyerText(z.string().nullable()),
  /** Checkout attributes (`<app id>.<key>`): an app reads its own keys only. */
  attributes: appOwnedField("keys", z.record(z.string(), z.string())),
  ...orderShippingAddressShape,
  /** The billing snapshot (Shopify's rule): the shipping address bills when `billingSameAsShipping`. */
  ...orderBillingAddressShape,
  paidAmount: z.number().nullable(),
  balanceDue: z.number().nullable(),
  version: z.number().int().min(1),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  deletedAt: nullableTimestampSchema,
  itemCount: z.number(),
  items: z.array(orderItemSchema),
  latestShipment: orderShipmentSummarySchema.nullable(),
  shipmentRecovery: orderShipmentRecoverySchema,
  paymentRecovery: orderPaymentRecoverySchema,
  refundAttempts: z.array(orderRefundAttemptSchema),
  activeRefundOperation: activeRefundOperationSchema.nullable(),
  ...orderListFactsShape,
  visit: z.object({
    source: buyerText(z.string().nullable()),
    medium: buyerText(z.string().nullable()),
    campaign: buyerText(z.string().nullable()),
    referrer: buyerText(z.string().nullable()),
    ad: z.boolean().openapi({ description: "A click id proves an ad; false proves nothing." }),
  }).nullable().openapi({
    description: "What the link that brought the buyer said (utm, linking host). Null for apps; the source is `channelSource`.",
  }),
  returnDeliveryShare: z.number().optional().openapi({ description: "Returned items' share of the delivery charge." }),
  overpaid: z.number().optional().openapi({ description: "Of `moneyToReturn`, beyond the total." }),
  failedRefund: z.number().optional(),
  tags: z.array(z.string()).optional(),
  returnedNotCharged: z.number().optional().openapi({ description: "Worth of items back unpaid for." }),
  editReadiness: orderEditReadinessSchema,
  /** The order's own fulfilment location; null means the store default. */
  fulfillmentLocationId: z.string().nullable(),
  /** Where the order's stock leaves from (its own location or the default); changeable while editReadiness.details allows. */
  fulfillmentLocation: z.object({
    id: z.string(),
    name: z.string(),
    explicit: z.boolean(),
  }).nullable(),
  supportRequests: z.array(orderSupportRequestSchema),
  pickup: orderPickupSchema.nullable(),
  /** Every fulfilment in the ledger (sent, picked up, performed), voided ones included. */
  fulfillments: z.array(adminOrderFulfilmentSchema),
  /** The order thread, once the buyer or staff started one; `unread` when the buyer wrote last. */
  conversation: z.object({ id: z.string(), unread: z.boolean() }).nullable(),
});

// ─────────────────────────────────────────
// Categories
// ─────────────────────────────────────────

/** Category summary — returned by listCategories (admin). */
export const categorySummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  imageUrl: z.string().nullable(),
  metaTitle: z.string().nullable(),
  metaDescription: z.string().nullable(),
  canonicalPath: z.string().nullable(),
  noIndex: z.boolean(),
  excludeFromSitemap: z.boolean(),
  createdAt: nullableIsoTimestampSchema,
  updatedAt: nullableIsoTimestampSchema,
  deletedAt: nullableIsoTimestampSchema,
  productCount: z.number(),
  status: categoryStatusSchema,
  revision: z.number().int().min(1),
  parentId: z.string().nullable(),
  depth: z.number().int().min(0).max(3),
  publishReady: z.boolean(),
});

/** Category detail — returned by getCategoryById (admin). */
export const categoryDetailSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  content: z.string().nullable(),
  imageUrl: z.string().nullable(),
  metaTitle: z.string().nullable(),
  metaDescription: z.string().nullable(),
  canonicalPath: z.string().nullable(),
  noIndex: z.boolean(),
  excludeFromSitemap: z.boolean(),
  deletedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  status: categoryStatusSchema,
  revision: z.number().int().min(1),
  parentId: z.string().nullable(),
  depth: z.number().int().min(0).max(3),
  /** The layout of its own listing, and the one of the products in it; null names none. */
  layout: z.string().nullable(),
  productLayout: z.string().nullable(),
  publishReadiness: z.object({
    ready: z.boolean(),
    eligibleProductCount: z.number().int().min(0),
    blockers: z.array(z.object({ code: z.string(), message: z.string() })),
    warnings: z.array(z.object({ code: z.string(), message: z.string() })),
  }),
});

// ─────────────────────────────────────────
// Customers
// ─────────────────────────────────────────

/** Customer summary — returned by listCustomers (admin). */
/**
 * How the dashboard titles a customer: accounts and merchant-made customers by
 * name; a checkout guest record by its phone ("01712-345678 · guest orders"),
 * since different people can order with one phone.
 */
const customerTitleFields = {
  kind: z.enum(["account", "guest", "merchant"]),
  /** The name on the record's most recent order (a guest record's secondary text). */
  latestOrderName: pii("name", z.string().nullable()),
};

export const customerSummarySchema = z.object({
  id: z.string(),
  name: pii("name", z.string()),
  email: pii("email", z.string().nullable()),
  /** E.164; null for a customer without a phone (keyed by email). */
  phone: pii("phone", z.string().nullable()),
  /** The default address (a staff order prefills it); null without one. */
  defaultAddress: z.object({
    countryCode: z.string(),
    line1: pii("address", z.string().nullable()),
    line2: pii("address", z.string().nullable()),
    dependentLocality: pii("address", z.string().nullable()),
    locality: buyerText(z.string().nullable()),
    adminArea: buyerText(z.string().nullable()),
    postalCode: buyerText(z.string().nullable()),
    /** Bangladesh adapter: delivery location ids and names. */
    city: z.string().nullable(),
    zone: z.string().nullable(),
    area: z.string().nullable(),
    cityName: z.string().nullable(),
    zoneName: z.string().nullable(),
    areaName: z.string().nullable(),
  }).nullable(),
  accountClaimedAt: z.string().nullable(),
  ...customerTitleFields,
  totalOrders: z.number(),
  totalSpent: z.number(),
  lastOrderAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Customer detail — returned by getCustomerById (admin). Full DB row. */
export const customerDetailSchema = z.object({
  id: z.string(),
  name: pii("name", z.string()),
  email: pii("email", z.string().nullable()),
  /** E.164; null for a customer without a phone (keyed by email). */
  phone: pii("phone", z.string().nullable()),
  accountClaimedAt: nullableTimestampSchema,
  ...customerTitleFields,
  phoneUnconfirmed: z.boolean().optional().openapi({
    description: "On the customer read: the number may be somebody else's (a foreign number once read as a Bangladeshi one). The record joins no account by it until staff confirm it (`POST /{id}/confirm-phone`) or change it.",
  }),
  /** How the account signs in: a proven contact changes only by a sign-in reset (`POST /{id}/reset-sign-in`). */
  signIn: z.object({
    phoneProven: z.boolean(),
    emailProven: z.boolean(),
    recovery: z.object({
      method: z.enum(["phone", "email"]).openapi({ description: "Which of the customer's contacts recovers the account (the phone or the email shown above)." }),
      expiresAt: z.number().int().openapi({ description: "Unix seconds: after it the recovery contact reaches nothing." }),
    }).nullable(),
  }).optional().openapi({ description: "On the customer read (not the history page's header)." }),
  totalOrders: z.number(),
  totalSpent: z.number(),
  lastOrderAt: nullableTimestampSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  deletedAt: nullableTimestampSchema,
  /** When staff erased the customer's personal data (the record is retired and its contact reads "[erased]"); null otherwise. */
  erasedAt: optionalNullableTimestampSchema,
  /** On a retired guest record whose every order joined this account by a verified contact. */
  mergedInto: z.object({ id: z.string(), name: pii("name", z.string()) }).nullable(),
  /** Normalised tags, alphabetical. */
  tags: z.array(z.string()),
  /** Marketing consent per channel for the customer's current address. */
  marketing: z.array(z.object({
    channel: z.enum(["email", "sms", "whatsapp", "push"]),
    status: z.enum(["subscribed", "pending", "unsubscribed", "not_subscribed"]),
    updatedAt: z.string().nullable(),
  })),
  /** The address book, the default first. */
  addresses: z.array(customerAddressSchema),
  /** Their orders pay no tax; `taxExemptionId` is the certificate or registration number (null: none). */
  taxExempt: z.boolean(),
  taxExemptionId: z.string().nullable(),
});

// ─────────────────────────────────────────
// Collections
// ─────────────────────────────────────────

/** Collection summary — returned by listCollections without large editor content. */
export const collectionSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  presentation: z.enum(["grid", "carousel"]),
  config: z.string(),
  sortOrder: z.number(),
  isActive: z.boolean(),
  revision: z.number().int().min(1),
  /** The layout its listing uses; null is the theme's default. */
  layout: z.string().nullable(),
  canonicalPath: z.string().nullable(),
  noIndex: z.boolean(),
  excludeFromSitemap: z.boolean(),
  createdAt: nullableIsoTimestampSchema,
  updatedAt: nullableIsoTimestampSchema,
  deletedAt: nullableIsoTimestampSchema,
});

/** Collection detail — returned by getCollectionById and mutations. */
export const collectionSchema = collectionSummarySchema.extend({
  /** The collection's handle (templates and apps name it `@collection:<handle>`); null only on a row written outside the dashboard. */
  slug: z.string().nullable(),
  description: z.string().nullable(),
  content: z.string().nullable(),
  metaTitle: z.string().nullable(),
  metaDescription: z.string().nullable(),
});

// ─────────────────────────────────────────
// Pages
// ─────────────────────────────────────────

/** Page — returned by page service endpoints. */
const pageFeaturedImageSchema = z
  .object({
    id: z.string(),
    url: z.string(),
    filename: z.string(),
    size: z.number(),
    mimeType: z.string().optional(),
    altText: z.string().nullable().optional(),
    width: z.number().nullable().optional(),
    height: z.number().nullable().optional(),
    folderId: z.string().nullable().optional(),
  })
  .passthrough();

export const pageSchema = z.object({
  id: z.string(),
  contentType: z.enum(["page", "article"]),
  title: z.string(),
  slug: z.string(),
  content: z.string(),
  excerpt: z.string().nullable(),
  author: z.string().nullable(),
  tags: z.array(z.string()),
  metaTitle: z.string().nullable(),
  metaDescription: z.string().nullable(),
  canonicalPath: z.string().nullable(),
  noIndex: z.boolean(),
  excludeFromSitemap: z.boolean(),
  isPublished: z.boolean(),
  hideHeader: z.boolean(),
  hideFooter: z.boolean(),
  hideTitle: z.boolean(),
  layout: z.string().nullable(),
  featuredImage: pageFeaturedImageSchema.nullable().optional(),
  publishedAt: nullableIsoTimestampSchema.optional(),
  sortOrder: z.number(),
  revision: z.number().int().min(1),
  createdAt: nullableIsoTimestampSchema,
  updatedAt: nullableIsoTimestampSchema,
  deletedAt: nullableIsoTimestampSchema,
});

/** A public CMS page retains truthful `updatedAt` for sitemap lastmod, but no editor revision. */
export const publicPageSchema = pageSchema.omit({ revision: true }).extend(localizedHandleFields);

/** An article as buyers get it: no `revision`; `updatedAt` feeds the blog's dateModified. */
export const publicArticleSchema = pageSchema.omit({ revision: true }).extend(localizedHandleFields);

// ─────────────────────────────────────────
// Attributes
// ─────────────────────────────────────────

/** Product attribute — returned by attributes service endpoints. */
export const attributeSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  filterable: z.boolean(),
  options: z.array(z.string()).nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  deletedAt: nullableTimestampSchema,
});

// ─────────────────────────────────────────
// Media
// ─────────────────────────────────────────

/** Media item — returned by media service endpoints. */
export const mediaSchema = z.object({
  id: z.string(),
  filename: z.string(),
  url: z.string(),
  kind: z.enum(["image", "video"]),
  objectKey: z.string(),
  size: z.number(),
  mimeType: z.string(),
  altText: z.string().nullable().optional(),
  caption: z.string().nullable().optional(),
  width: z.number().nullable().optional(),
  height: z.number().nullable().optional(),
  /** Largest pre-generated WebP rendition; null when only the original exists. */
  variantWidth: z.number().int().nullable().optional(),
  ground: z.enum(MEDIA_GROUNDS).nullable().openapi({
    description: "What lies behind the thing on the photo: `white` for a studio's white, `clear` for a cut-out, `scene` for anything else. The theme lays the first two on the page's own ground. Null while nobody measured it, and for a video.",
  }),
  focus: z.object({ x: z.number().int(), y: z.number().int(), automatic: z.boolean() }).nullable().openapi({
    description: "The point to keep in view when a frame cuts the photo, in whole percents from the left and the top. `automatic`: the dashboard measured it and nobody moved it. Null while nobody measured it, and for a video.",
  }),
  durationMs: z.number().nullable().optional(),
  posterMediaId: z.string().nullable().optional(),
  posterUrl: z.string().nullable(),
  folderId: z.string().nullable(),
  status: z.enum(["ready", "trashed", "deleting", "deleted"]),
  revision: z.number().int().min(1).openapi({ description: "Send it as `expectedRevision` to change the file; every change advances it." }),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  trashedAt: nullableIsoTimestampSchema,
  deletedAt: nullableIsoTimestampSchema,
});

/** Media folder. */
export const mediaFolderSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.number().int().min(1),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  deletedAt: nullableTimestampSchema,
});

/** Delivery shipment. */
export const deliveryShipmentSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  providerId: z.string().nullable(),
  providerType: z.string().nullable(),
  status: z.string(),
  rawStatus: z.string().nullable(),
  externalId: z.string().nullable(),
  trackingId: z.string().nullable(),
  trackingUrl: z.string().nullable(),
  courierName: z.string().nullable(),
  note: z.string().nullable(),
  metadata: z.string().nullable(),
  lastChecked: nullableTimestampSchema,
  shipmentAmount: z.number().nullable(),
  courierCharge: z.number().nullable().openapi({ description: "What the courier charges the store for this parcel, as it answered the booking." }),
  labelUrl: z.string().nullable().openapi({ description: "The courier's printable label: its own page, or this API's address of the PDF the store keeps (a path)." }),
  documents: z.array(z.object({
    kind: z.enum(SHIPMENT_DOCUMENT_KINDS),
    name: z.string(),
    url: z.string().nullable(),
    missing: z.enum(SHIPMENT_DOCUMENT_FAULTS).nullable(),
  })).openapi({ description: "The papers the courier sent for the store to keep. One with `missing` could not be kept (the parcel is booked all the same): get it from the courier's own page." }),
  isFinalShipment: z.boolean().nullable(),
  pickedUpAt: z.number().int().nullable().openapi({ description: "The courier has the parcel, since then (Unix seconds)." }),
  returningAt: z.number().int().nullable().openapi({ description: "The parcel, or the rest of a partly delivered one, is on its way back, since then (Unix seconds). Empty once staff have it." }),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
