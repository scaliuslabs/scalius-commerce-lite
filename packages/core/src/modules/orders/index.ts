// Orders domain: the order record, staff editing, the status lifecycle,
// returns, receipts and payment recovery. Checkout commits orders
// (modules/checkout) and fulfilment hands them over (modules/fulfilment).
export * from "./browser";
export * from "./validation";
export * from "./shipping-address";
export * from "./billing-address";
export * from "./payment-terms-columns";
export * from "./admin/list";
export * from "./run-refusal";
export { presentRecentOrders, readHomeOrders, recentOrdersQuery } from "./admin/home";
export * from "./admin/detail";
export { heldCourierReport } from "./admin/shared";
export * from "./admin/refund-kept";
export * from "./admin/payment-issue-settled";
export * from "./admin/quote";
export * from "./admin/create";
export * from "./admin/point-of-sale";
export * from "./commit-order";
export * from "./admin/order-edit";
export type { OrderEditServices } from "./admin/order-edit-lines";
export { LINE_FLOOR_REASONS, type LineFloorReason } from "./admin/order-edit-read";
export * from "./admin/edit";
export { changeOrderLineAnswers } from "./admin/line-answers";
export { ORDER_TAG_BULK_MAX_ORDERS, orderHasTagCondition, setOrderTags, tagOrders } from "./admin/tags";
export { DELIVERY_CHARGE_LOCKS, type DeliveryChargeChange, type DeliveryChargeLock } from "./admin/delivery-charge";
export * from "./admin/readiness";
export * from "./admin/fulfillment-location";
export * from "./admin/archive";
export * from "./status/lifecycle";
export * from "./account-orders";
export * from "./account-claims";
export * from "./order-proof";
export * from "./payment-recovery";
export * from "./order-support-requests";
export * from "./returns/returns";
export * from "./returns/validation";
export * from "./status/policy";
export { noOpenCancelRequestCondition, openRequestCondition, orderActionFactsSelection, orderActionsFromFacts, unsettledParcelCondition, type OrderActionFactsRow } from "./status/action-facts";
export * from "./number";
export * from "./timeline";
export * from "./invoices/service";
export * from "./lookup";
export * from "./stale-incomplete";
export { readEndedCheckout } from "./unplaced";
export * from "./history-retention";
export * from "./invoices/printable-artifact";
export * from "./fulfilment-reads";
export * from "./holds";
export * from "./line-types";
// The buyer's rows of an order (a kit's split item is one), for buyer reads outside this domain.
export {
  buyerLineUnitPrice,
  foldBuyerOrderLines,
  ORDER_RECEIPT_TOKEN_TTL_SECONDS,
  type OrderReceiptValidationResult,
  isOrderReceiptToken,
  createOrderReceiptToken,
  hashOrderReceiptToken,
  recordOrderReceipt,
  validateOrderReceiptProof,
  PAY_LINK_SOURCE,
  PAY_LINK_TTL_SECONDS,
  type PayLinkState,
  isPayLinkToken,
  issuePayLink,
  readPayLink,
  payLinksOf,
  allowPayLinks,
  turnOffPayLinks,
} from "../order-kernel";
