// Support-request cases, read side: the case view, the buyer's eligible
// actions and the admin status rules. Case writes (submit, resolve) live in
// the conversations domain (`conversations/order-cases.ts`), which records
// them on the order thread. Reads only: never mutates payments, stock,
// delivery or order status.
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { buildBatchGuard, type Database } from "@scalius/database/client";
import {
  deliveryShipments,
  FulfillmentStatus,
  OrderStatus,
  orderItems,
  orderSupportRequests,
  orders,
  PaymentStatus,
  settings,
  orderReturns,
} from "@scalius/database/schema";
import { qualifiedColumn } from "../../utils/qualified-column";
import { ConflictError, ValidationError } from "@scalius/core/errors";
import { listOrderRefundAttempts, summarizeActiveRefundOperation } from "../payments";
import { buyerLineNames, noActiveRefundAttemptForOrderIdCondition, orderLineOrder } from "../order-kernel";
import {
  cancellationUnavailableReason,
  CUSTOMER_REQUEST_ACTION_COPY,
  CUSTOMER_REQUEST_STATE_REASONS,
  CUSTOMER_REQUEST_TYPES,
  customerRequestDeliveryMode,
  type CustomerRequestPolicy,
  type CustomerRequestType,
  getCustomerRequestIntro,
  customerRequestsDocument,
  projectCustomerRequestActions,
} from "../settings";
import type { OrderSupportRequestView } from "./types";

export type { OrderSupportRequestView };

export const CUSTOMER_ORDER_SUPPORT_REQUEST_TYPES = CUSTOMER_REQUEST_TYPES;

export type CustomerOrderSupportRequestType = CustomerRequestType;
type SupportRequestSeverity = OrderSupportRequestView["severity"];

export const ORDER_SUPPORT_REQUEST_STATUSES = [
  "submitted",
  "under_review",
  "approved",
  "rejected",
  "withdrawn",
  "completed",
] as const;

export const ADMIN_ORDER_SUPPORT_REQUEST_STATUSES = [
  "under_review",
  "approved",
  "rejected",
  "completed",
] as const;

export type AdminOrderSupportRequestStatus =
  typeof ADMIN_ORDER_SUPPORT_REQUEST_STATUSES[number];

export interface CustomerOrderSupportRequestAction {
  type: CustomerOrderSupportRequestType;
  label: string;
  description: string;
  eligible: boolean;
  disabledReason: string | null;
  /** A return: the delivered lines the buyer may choose from, with the units handed over. */
  returnableItems?: ReturnableOrderLine[];
}

/** A line that reached the buyer (shipped and delivered, or picked up), so it can come back. */
export interface ReturnableOrderLine {
  orderItemId: string;
  productName: string;
  variantLabel: string | null;
  quantity: number;
}

/** The lines of a return request and how many of each come back. */
export interface SupportRequestItemInput {
  orderItemId: string;
  quantity: number;
}

export interface CreateCustomerOrderSupportRequestInput {
  type: CustomerOrderSupportRequestType;
  reason: string;
  message?: string | null;
  /** A return names its lines (buyer QA m4); other requests name none. */
  items?: SupportRequestItemInput[];
}

/** The order's lines that reached the buyer: ship and pickup lines with handed-over units. */
export function returnableOrderLines(items: ReadonlyArray<{
  id: string;
  productName: string | null;
  variantLabel?: string | null;
  fulfillmentType: string;
  fulfilledQuantity: number;
}>): ReturnableOrderLine[] {
  return items
    .filter((item) => (item.fulfillmentType === "ship" || item.fulfillmentType === "pickup") && item.fulfilledQuantity > 0)
    .map((item) => ({
      orderItemId: item.id,
      productName: item.productName ?? "",
      variantLabel: item.variantLabel ?? null,
      quantity: item.fulfilledQuantity,
    }));
}

/** Reads the order's returnable lines (the receipt and the request check them). */
export async function readReturnableOrderLines(db: Database, orderId: string): Promise<ReturnableOrderLine[]> {
  return returnableOrderLines(await db
    .select({
      id: orderItems.id,
      ...buyerLineNames(),
      fulfillmentType: orderItems.fulfillmentType,
      fulfilledQuantity: orderItems.fulfilledQuantity,
    })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(...orderLineOrder())
    .all());
}

export interface UpdateAdminOrderSupportRequestStatusInput {
  status: AdminOrderSupportRequestStatus;
  note?: string | null;
  actorId?: string | null;
  returnId?: string | null;
}

export interface AdminOrderSupportRequestTransition {
  changed: boolean;
  active: boolean;
  terminal: boolean;
}

export interface SupportRequestRow {
  id: string;
  orderId: string;
  customerId: string | null;
  type: string;
  status: string;
  reason: string;
  activeKey: string | null;
  returnId: string | null;
  /** An accepted return whose goods have not all come back yet (1). */
  goodsAwaited?: number;
  submittedAt: number | null;
  resolvedAt: number | null;
  createdAt: number | null;
  updatedAt: number | null;
}

export type SupportRequestActionOrderState = {
  id: string;
  customerId?: string | null;
  status: string;
  paymentStatus: string;
  fulfillmentStatus: string;
  paidAmountMinor: number;
  /** The order's delivery method; the cancellation wording names collection or the service instead of shipping. */
  shippingMethodKind?: string | null;
  requiresShipping?: boolean | null;
};

type SupportRequestActionContext = {
  hasShipment: boolean;
  hasActiveRefundOperation: boolean;
  activeRequestTypes: ReadonlySet<string>;
  /** The lines that reached the buyer; absent: not read (the return names no lines). */
  returnableItems?: readonly ReturnableOrderLine[];
};

/** A return, per line: offered once the order is delivered, for the lines that reached the buyer. */
function returnAction(
  order: SupportRequestActionOrderState,
  returnableItems: readonly ReturnableOrderLine[] | undefined,
): CustomerOrderSupportRequestAction {
  const delivered = RETURN_REQUEST_STATUSES.has(order.status);
  const eligible = delivered && (returnableItems === undefined || returnableItems.length > 0);
  return {
    ...createAction("return", eligible, eligible ? null : CUSTOMER_REQUEST_STATE_REASONS.returnUnavailable),
    ...(returnableItems && eligible ? { returnableItems: [...returnableItems] } : {}),
  };
}

const ACTIVE_SUPPORT_REQUEST_STATUSES = new Set<string>([
  "submitted",
  "under_review",
  "approved",
]);

const TERMINAL_SUPPORT_REQUEST_STATUSES = new Set<string>([
  "rejected",
  "withdrawn",
  "completed",
]);

const SUPPORT_REQUEST_TYPE_SET = new Set<string>(CUSTOMER_ORDER_SUPPORT_REQUEST_TYPES);
const ORDER_SUPPORT_REQUEST_STATUS_SET = new Set<string>(ORDER_SUPPORT_REQUEST_STATUSES);
const ADMIN_ORDER_SUPPORT_REQUEST_STATUS_SET = new Set<string>(ADMIN_ORDER_SUPPORT_REQUEST_STATUSES);

const ADMIN_SUPPORT_REQUEST_TRANSITIONS: Record<string, readonly AdminOrderSupportRequestStatus[]> = {
  submitted: ["under_review", "approved", "rejected", "completed"],
  under_review: ["approved", "rejected", "completed"],
  approved: ["completed"],
};

export const supportRequestSelectFields = {
  id: orderSupportRequests.id,
  orderId: orderSupportRequests.orderId,
  customerId: orderSupportRequests.customerId,
  type: orderSupportRequests.type,
  status: orderSupportRequests.status,
  reason: orderSupportRequests.reason,
  activeKey: orderSupportRequests.activeKey,
  returnId: orderSupportRequests.returnId,
  goodsAwaited: sql<number>`CASE WHEN ${orderSupportRequests.type} = 'return' AND ${orderSupportRequests.status} = 'approved' AND NOT EXISTS (
    SELECT 1 FROM ${orderReturns} AS asked_return
    WHERE asked_return.id = ${qualifiedColumn(orderSupportRequests.returnId)} AND asked_return.status NOT IN ('requested', 'approved', 'receiving')
  ) THEN 1 ELSE 0 END`.mapWith(Number),
  submittedAt: sql<number | null>`CAST(${orderSupportRequests.submittedAt} AS INTEGER)`,
  resolvedAt: sql<number | null>`CAST(${orderSupportRequests.resolvedAt} AS INTEGER)`,
  createdAt: sql<number | null>`CAST(${orderSupportRequests.createdAt} AS INTEGER)`,
  updatedAt: sql<number | null>`CAST(${orderSupportRequests.updatedAt} AS INTEGER)`,
};

const STATUS_COPY: Record<string, { label: string; severity: SupportRequestSeverity }> = {
  submitted: { label: "Submitted", severity: "info" },
  under_review: { label: "Under review", severity: "warning" },
  approved: { label: "Approved", severity: "success" },
  rejected: { label: "Rejected", severity: "danger" },
  withdrawn: { label: "Withdrawn", severity: "info" },
  completed: { label: "Completed", severity: "success" },
};

const PRE_SHIPMENT_CANCEL_STATUSES = new Set<string>([
  OrderStatus.PENDING,
  OrderStatus.PROCESSING,
  OrderStatus.CONFIRMED,
]);

// A return is for goods the buyer received: never while the parcel is on its
// way (buyer QA m4; the merchant's own return flow refuses it too).
const RETURN_REQUEST_STATUSES = new Set<string>([
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
]);

const REFUND_REQUEST_STATUSES = new Set<string>([
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
  OrderStatus.RETURNED,
]);
const REFUNDABLE_PAYMENT_STATUSES = new Set<string>([
  PaymentStatus.PAID,
  PaymentStatus.PARTIAL,
  PaymentStatus.PARTIALLY_REFUNDED,
]);

function timestampToIso(timestamp: number | null | undefined): string | null {
  if (!timestamp) return null;
  return new Date(timestamp * 1000).toISOString();
}

function normalizeSupportRequestType(type: string): CustomerOrderSupportRequestType {
  if (SUPPORT_REQUEST_TYPE_SET.has(type)) return type as CustomerOrderSupportRequestType;
  return "refund";
}

export function isSupportRequestType(type: string): type is CustomerOrderSupportRequestType {
  return SUPPORT_REQUEST_TYPE_SET.has(type);
}

export function normalizeAdminSupportRequestStatus(
  status: string,
): AdminOrderSupportRequestStatus {
  if (ADMIN_ORDER_SUPPORT_REQUEST_STATUS_SET.has(status)) {
    return status as AdminOrderSupportRequestStatus;
  }
  throw new ValidationError("Unsupported support request status.");
}

export function getOrderSupportRequestStatusLabel(status: string): string {
  return STATUS_COPY[status]?.label ?? status;
}

function openRequestReason(activeRequestTypes: ReadonlySet<string>): string {
  const [type] = [...activeRequestTypes];
  const copy = type && isSupportRequestType(type)
    ? CUSTOMER_REQUEST_ACTION_COPY[type]
    : null;
  return copy
    ? `${copy.label} is already open for this order.`
    : "A support request is already open for this order.";
}

function createAction(
  type: CustomerOrderSupportRequestType,
  eligible: boolean,
  disabledReason: string | null = null,
): CustomerOrderSupportRequestAction {
  const copy = CUSTOMER_REQUEST_ACTION_COPY[type];
  return {
    type,
    label: copy.requestLabel,
    description: copy.description,
    eligible,
    disabledReason,
  };
}

export function formatOrderSupportRequest(row: SupportRequestRow): OrderSupportRequestView {
  const type = normalizeSupportRequestType(row.type);
  const status = STATUS_COPY[row.status] ?? { label: row.status, severity: "info" as const };
  return {
    id: row.id,
    orderId: row.orderId,
    customerId: row.customerId,
    type,
    status: row.status,
    active: Boolean(row.activeKey) && ACTIVE_SUPPORT_REQUEST_STATUSES.has(row.status),
    severity: status.severity,
    label: `${CUSTOMER_REQUEST_ACTION_COPY[type].label} ${status.label.toLowerCase()}`,
    actionLabel: CUSTOMER_REQUEST_ACTION_COPY[type].requestLabel,
    reason: row.reason,
    returnId: row.returnId,
    goodsAwaited: row.goodsAwaited === 1,
    submittedAt: timestampToIso(row.submittedAt),
    resolvedAt: timestampToIso(row.resolvedAt),
    createdAt: timestampToIso(row.createdAt),
    updatedAt: timestampToIso(row.updatedAt),
  };
}

export function getActiveSupportRequestTypes(
  requests: OrderSupportRequestView[],
): ReadonlySet<CustomerOrderSupportRequestType> {
  return new Set(requests.filter((request) => request.active).map((request) => request.type));
}

export function getAdminOrderSupportRequestTransition(
  currentStatus: string,
  targetStatus: string,
): AdminOrderSupportRequestTransition {
  const target = normalizeAdminSupportRequestStatus(targetStatus);
  if (!ORDER_SUPPORT_REQUEST_STATUS_SET.has(currentStatus)) {
    throw new ConflictError("This support request is in an unknown state. Please refresh.");
  }

  if (currentStatus === target) {
    return {
      changed: false,
      active: ACTIVE_SUPPORT_REQUEST_STATUSES.has(currentStatus),
      terminal: TERMINAL_SUPPORT_REQUEST_STATUSES.has(currentStatus),
    };
  }

  if (TERMINAL_SUPPORT_REQUEST_STATUSES.has(currentStatus)) {
    throw new ConflictError("This support request has already been settled.");
  }

  const allowedTargets = ADMIN_SUPPORT_REQUEST_TRANSITIONS[currentStatus] ?? [];
  if (!allowedTargets.includes(target)) {
    throw new ValidationError("This support request cannot move to that status.");
  }

  return {
    changed: true,
    active: ACTIVE_SUPPORT_REQUEST_STATUSES.has(target),
    terminal: TERMINAL_SUPPORT_REQUEST_STATUSES.has(target),
  };
}

export function getCustomerOrderSupportRequestActions(
  order: SupportRequestActionOrderState,
  context: SupportRequestActionContext,
): CustomerOrderSupportRequestAction[] {
  const openRequestCount = context.activeRequestTypes.size;
  if (openRequestCount > 0) {
    const reason = openRequestReason(context.activeRequestTypes);
    return CUSTOMER_ORDER_SUPPORT_REQUEST_TYPES.map((type) => createAction(type, false, reason));
  }

  if (context.hasActiveRefundOperation) {
    const reason = "A refund is already being processed for this order.";
    return CUSTOMER_ORDER_SUPPORT_REQUEST_TYPES.map((type) => createAction(type, false, reason));
  }

  const canCancel =
    PRE_SHIPMENT_CANCEL_STATUSES.has(order.status) &&
    order.fulfillmentStatus === FulfillmentStatus.PENDING &&
    !context.hasShipment;
  const canRequestRefund =
    order.paidAmountMinor > 0 &&
    REFUNDABLE_PAYMENT_STATUSES.has(order.paymentStatus) &&
    REFUND_REQUEST_STATUSES.has(order.status);

  return [
    createAction(
      "cancel_pre_shipment",
      canCancel,
      canCancel ? null : cancellationUnavailableReason(customerRequestDeliveryMode(order)),
    ),
    returnAction(order, context.returnableItems),
    createAction(
      "refund",
      canRequestRefund,
      canRequestRefund
        ? null
        : CUSTOMER_REQUEST_STATE_REASONS.refundUnavailable,
    ),
  ];
}

export function applyCustomerRequestPolicyToSupportActions(
  policy: CustomerRequestPolicy,
  actions: readonly CustomerOrderSupportRequestAction[],
  options: {
    includeHidden?: boolean;
    /** The order the actions are for; its delivery method words the cancellation. */
    order?: Pick<SupportRequestActionOrderState, "shippingMethodKind" | "requiresShipping">;
  } = {},
): CustomerOrderSupportRequestAction[] {
  return projectCustomerRequestActions(policy, actions, {
    includeHidden: options.includeHidden,
    deliveryMode: options.order ? customerRequestDeliveryMode(options.order) : undefined,
  }).map((action) => {
    const returnableItems = action.eligible
      ? actions.find((source) => source.type === action.type)?.returnableItems
      : undefined;
    return {
      type: action.type,
      label: action.label,
      description: action.description,
      eligible: action.eligible,
      disabledReason: action.disabledReason,
      ...(returnableItems ? { returnableItems } : {}),
    };
  });
}

export async function listOrderSupportRequests(
  db: Database,
  orderId: string,
): Promise<OrderSupportRequestView[]> {
  const rows = await db
    .select(supportRequestSelectFields)
    .from(orderSupportRequests)
    .where(eq(orderSupportRequests.orderId, orderId))
    .orderBy(desc(orderSupportRequests.createdAt), desc(orderSupportRequests.id));

  return rows.map(formatOrderSupportRequest);
}

export async function getReceiptOrderSupportRequestStateForOrder(
  db: Database,
  order: SupportRequestActionOrderState,
): Promise<{
  supportRequests: OrderSupportRequestView[];
  supportRequestActions: CustomerOrderSupportRequestAction[];
  supportRequestIntro: string;
}> {
  const state = await buildOrderSupportRequestState(db, order);
  return {
    supportRequests: state.supportRequests,
    supportRequestActions: state.supportRequestActions,
    supportRequestIntro: state.supportRequestIntro,
  };
}

export function customerAccountOwnershipCondition(customerId: string) {
  return eq(orders.accountOwnerCustomerId, customerId);
}

/** The order facts a case decision needs; account callers must own the order. */
export async function selectSupportRequestOrderState(
  db: Database,
  orderId: string,
  expectedCustomerId?: string,
): Promise<SupportRequestActionOrderState | undefined> {
  return db
    .select({
      id: orders.id,
      customerId: orders.customerId,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      fulfillmentStatus: orders.fulfillmentStatus,
      paidAmountMinor: orders.paidAmountMinor,
      shippingMethodKind: orders.shippingMethodKind,
      requiresShipping: orders.requiresShipping,
    })
    .from(orders)
    .where(expectedCustomerId
      ? and(
        eq(orders.id, orderId),
        customerAccountOwnershipCondition(expectedCustomerId),
        isNull(orders.deletedAt),
      )
      : and(
        eq(orders.id, orderId),
        isNull(orders.deletedAt),
      ))
    .get();
}

export const SUPPORT_REQUEST_ELIGIBILITY_CHANGED = "SUPPORT_REQUEST_ELIGIBILITY_CHANGED";

/**
 * Keep the shared policy projection's facts true until the case commits.
 * Snapshot comparisons avoid a second implementation of the action policy;
 * changing any decision input asks the buyer to refresh instead. Related
 * shipment, refund and return-line facts are checked inside the same batch.
 */
export function buildOrderSupportRequestCommitGuard(
  db: Database,
  order: SupportRequestActionOrderState,
  options: {
    type: CustomerOrderSupportRequestType;
    policyRevision: number;
    expectedCustomerId: string | null;
    items: readonly SupportRequestItemInput[];
  },
) {
  const policyRow = sql`SELECT 1 FROM ${settings}
    WHERE ${settings.category} = 'customer_requests' AND ${settings.key} = 'document'`;
  const conditions = [
    sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${and(
      eq(orders.id, order.id),
      isNull(orders.deletedAt),
      eq(orders.status, order.status),
      eq(orders.paymentStatus, order.paymentStatus),
      eq(orders.fulfillmentStatus, order.fulfillmentStatus),
      eq(orders.paidAmountMinor, order.paidAmountMinor),
      order.customerId == null ? isNull(orders.customerId) : eq(orders.customerId, order.customerId),
      options.expectedCustomerId ? customerAccountOwnershipCondition(options.expectedCustomerId) : undefined,
    )})`,
    options.policyRevision === 0
      ? sql`NOT EXISTS (${policyRow})`
      : sql`EXISTS (${policyRow} AND ${settings.revision} = ${options.policyRevision})`,
    noActiveRefundAttemptForOrderIdCondition(order.id),
  ];
  if (options.type === "cancel_pre_shipment") {
    conditions.push(sql`NOT EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.orderId} = ${order.id})`);
  }
  if (options.type === "return") {
    const returnable = and(
      eq(orderItems.orderId, order.id),
      sql`${orderItems.fulfillmentType} IN ('ship', 'pickup')`,
      sql`${orderItems.fulfilledQuantity} > 0`,
    );
    conditions.push(sql`EXISTS (SELECT 1 FROM ${orderItems} WHERE ${returnable})`);
    // A single JSON bind keeps a return with many lines within D1's limit.
    conditions.push(sql`NOT EXISTS (
      SELECT 1 FROM json_each(${JSON.stringify(options.items.map(({ orderItemId, quantity }) => ({ orderItemId, quantity })))}) AS requested
      WHERE NOT EXISTS (SELECT 1 FROM ${orderItems} WHERE ${returnable}
        AND ${orderItems.id} = json_extract(requested.value, '$.orderItemId')
        AND ${orderItems.fulfilledQuantity} >= CAST(json_extract(requested.value, '$.quantity') AS INTEGER))
    )`);
  }
  return buildBatchGuard(db, and(...conditions)!, SUPPORT_REQUEST_ELIGIBILITY_CHANGED);
}

/** Cases, eligible actions and policy for one order (reads only). */
export async function buildOrderSupportRequestState(
  db: Database,
  order: SupportRequestActionOrderState,
): Promise<{
  /** The delivered lines a return may name (none before delivery). */
  returnableItems: ReturnableOrderLine[];
  supportRequests: OrderSupportRequestView[];
  supportRequestActions: CustomerOrderSupportRequestAction[];
  allSupportRequestActions: CustomerOrderSupportRequestAction[];
  supportRequestIntro: string;
  hasShipment: boolean;
  hasActiveRefundOperation: boolean;
  policy: CustomerRequestPolicy;
  policyRevision: number;
  policyInvalid: boolean;
}> {
  const [shipmentRows, supportRequests, refundAttemptViews, policyDocument, returnableItems] = await Promise.all([
    db
      .select({ id: deliveryShipments.id })
      .from(deliveryShipments)
      .where(eq(deliveryShipments.orderId, order.id))
      .limit(1),
    listOrderSupportRequests(db, order.id),
    listOrderRefundAttempts(db, order.id),
    customerRequestsDocument.readDetailed(db),
    // Lines are read only once a return can be asked for (a delivered order).
    RETURN_REQUEST_STATUSES.has(order.status) ? readReturnableOrderLines(db, order.id) : Promise.resolve([]),
  ]);
  const { value: policy, revision: policyRevision, invalid: policyInvalid } = policyDocument;
  const activeRefundOperation = summarizeActiveRefundOperation(refundAttemptViews, "admin");
  const activeRequestTypes = getActiveSupportRequestTypes(supportRequests);
  const baseActions = getCustomerOrderSupportRequestActions(order, {
    hasShipment: shipmentRows.length > 0,
    hasActiveRefundOperation: Boolean(activeRefundOperation),
    activeRequestTypes,
    returnableItems,
  });
  return {
    returnableItems,
    supportRequests,
    supportRequestActions: applyCustomerRequestPolicyToSupportActions(policy, baseActions, { order }),
    allSupportRequestActions: applyCustomerRequestPolicyToSupportActions(
      policy,
      baseActions,
      { includeHidden: true, order },
    ),
    supportRequestIntro: getCustomerRequestIntro(policy),
    hasShipment: shipmentRows.length > 0,
    hasActiveRefundOperation: Boolean(activeRefundOperation),
    policy,
    policyRevision,
    policyInvalid,
  };
}
