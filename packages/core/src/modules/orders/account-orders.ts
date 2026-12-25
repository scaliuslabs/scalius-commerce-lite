// src/modules/orders/account-orders.ts
// A signed-in buyer's own orders: the account order list (cursor pages and
// totals), the order detail with its payments, refunds, shipments, support
// requests and tracking timeline, and the buyer-facing status words.

import { checkoutHoldExpiredSql, isOnlinePaymentMethod, paymentHeldSql, setAsideRowSql } from "../payments";
import {
    BUYER_ORDER_STATUS_WORDS_EN,
    buyerOrderStatusWord,
    buyerOrderView,
    type BuyerOrderFacts,
    type BuyerOrderStatusWord,
} from "@scalius/shared/buyer-order-view";
import {
    codTracking,
    customerAddresses,
    customers,
    deliveryProviders,
    deliveryShipments,
    media,
    notificationOutbox,
    orderItems,
    orderPayments,
    orderSupportRequests,
    orders,
    OrderStatus,
    paymentDisputes,
    paymentPlans,
    PaymentPlanStatus,
    PaymentRecordStatus,
    PaymentStatus,
    products,
    ShipmentStatus,
} from "@scalius/database/schema";
import { and, desc, eq, inArray, isNotNull, isNull, notInArray, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { fromMinor } from "@scalius/shared/money";
import { refundedOfTotalMinor } from "@scalius/shared/order-summary-rows";
import { SETTLED_SHIPMENT_STATUSES } from "@scalius/shared/shipment-state";
import { buyerLineNames, buyerLineUnitPrice, foldBuyerOrderLines, type ParcelItem, parcelItemsSql, readParcelItems, returnedNotChargedMinorSql, unitsLeftSql } from "../order-kernel";
import { presentBuyerPaymentTerms } from "./payment-terms-columns";
import { NotFoundError, ValidationError } from "@scalius/core/errors";
import { storedObjectKeyUrl } from "../../integrations/storage";
import { publishedMediaObjectKey } from "../media-references";
import { customerAddressFromRow } from "../customers";
import { orderShippingAddressSelection } from "./shipping-address";
import { orderLineTypesSql, parseOrderLineTypes } from "./line-types";
import type { OrderShippingAddressFields } from "./types";
import { type BuyerRefund, listBuyerRefunds, summarizeActiveRefundOperation } from "../payments";
import { CUSTOMER_REQUEST_ACTION_COPY, getCustomerRequestPolicy } from "../settings";
import { orderMoneyAmounts, orderMoneySelection } from "./money";
import {
    presentBuyerLineAddOns,
    presentOrderLineFulfilment,
    presentOrderPickup,
    presentShippingMethodKind,
} from "./line-presentation";
import { buyerOrderAddOnTotals } from "@scalius/shared/add-on-folding";
import { findOrderConversationId, listBuyerOrderFulfilments } from "./fulfilment-reads";
import {
    applyCustomerRequestPolicyToSupportActions,
    customerAccountOwnershipCondition,
    getActiveSupportRequestTypes,
    getCustomerOrderSupportRequestActions,
    listOrderSupportRequests,
    returnableOrderLines,
    type OrderSupportRequestView,
} from "./order-support-requests";

// ─────────────────────────────────────────
// Queries
// ─────────────────────────────────────────

const timestampToIso = (timestamp: number | null): string | null => {
    if (!timestamp) return null;
    return new Date(timestamp * 1000).toISOString();
};

export interface CustomerOrderShipmentSummary {
    id: string;
    providerType: string;
    providerName: string | null;
    status: string;
    statusLabel: string;
    rawStatus: string | null;
    trackingId: string | null;
    trackingUrl: string | null;
    courierName: string | null;
    lastChecked: string | null;
    updatedAt: string | null;
    createdAt: string | null;
}

export function buildCustomerOrderItemDetailProjection() {
    return {
        id: orderItems.id,
        productId: orderItems.productId,
        variantId: orderItems.variantId,
        quantity: orderItems.quantity,
        ...buyerLineNames(),
        productSlug: products.slug,
        productImageObjectKey: publishedMediaObjectKey(),
        productImageStatus: media.status,
        unitPriceMinor: orderItems.unitPriceMinor,
        lineSubtotalMinor: orderItems.lineSubtotalMinor,
        discountAmountMinor: orderItems.discountAmountMinor,
        taxableAmountMinor: orderItems.taxableAmountMinor,
        taxAmountMinor: orderItems.taxAmountMinor,
        fulfillmentType: orderItems.fulfillmentType,
        fulfilledQuantity: orderItems.fulfilledQuantity,
        fulfillableQuantity: unitsLeftSql(),
        properties: orderItems.properties,
        propertiesPriceMinor: orderItems.propertiesPriceMinor,
        baseUnitPriceMinor: orderItems.baseUnitPriceMinor,
        createdAt: sql<number>`CAST(${orderItems.createdAt} AS INTEGER)`,
    };
}

type CustomerOrderListItem = {
    id: string;
    orderId: string;
    productId: string;
    variantId: string | null;
    quantity: number;
    unitPriceMinor: number;
    productName: string | null;
    productSlug: string | null;
    productImage: string | null;
    variantLabel: string | null;
    properties: string | null;
};

function historicalOrderImageUrl(
    objectKey: string | null,
    status: string | null,
): string | null {
    return objectKey && (status === "ready" || status === "trashed")
        ? storedObjectKeyUrl(objectKey, { source: "order line image" })
        : null;
}

export interface CustomerOrderDetailTimelineEvent {
    id: string;
    type: "order" | "payment" | "refund" | "request";
    /** A request's type (cancel_pre_shipment, return, refund), so a storefront words it in its page's language. */
    requestType?: string;
    status: string;
    label: string;
    happenedAt: string | null;
    details?: string | null;
    /** A refund: how much, and for what. */
    amount?: number;
    currency?: string;
    items?: ParcelItem[];
}

/** Where an order is, in the buyer's words; never provider or internal states. */
type CustomerOrderMilestone =
    | "placed"
    | "confirmed"
    | "shipped"
    | "coming_back"
    | "delivered"
    | "cancelled"
    | "returned"
    | "refunded"
    | "partially_refunded";

const CUSTOMER_ORDER_STEPS = ["placed", "confirmed", "shipped", "delivered"] as const;
type CustomerOrderStep = typeof CUSTOMER_ORDER_STEPS[number];

const MILESTONE_COPY: Record<CustomerOrderMilestone, { label: string; details: string | null }> = {
    placed: { label: "Order placed", details: "We received your order." },
    confirmed: { label: "Confirmed", details: "The store confirmed your order." },
    shipped: { label: "On its way", details: "Your order is with the courier." },
    coming_back: { label: BUYER_ORDER_STATUS_WORDS_EN.coming_back, details: null },
    delivered: { label: "Delivered", details: null },
    cancelled: { label: "Cancelled", details: null },
    returned: { label: "Returned", details: null },
    refunded: { label: "Refunded", details: null },
    partially_refunded: { label: "Partly refunded", details: null },
};

/** Where the tracker puts an order (its steps; the storefront words them for pickup and service). */
function orderMilestone({ status, fulfillmentStatus, comingBack }: CustomerOrderTrackingInput["order"]): CustomerOrderMilestone {
    const word = buyerOrderStatusWord({ status, fulfillmentStatus, comingBack: Boolean(Number(comingBack)) });
    return word === "awaiting_payment" || word === "checkout_expired" ? "placed" : word as CustomerOrderMilestone;
}

/** Every status change is recorded once in the notification outbox, whichever channels are on. */
const NOTIFICATION_MILESTONE: Record<string, CustomerOrderMilestone> = {
    order_confirmed: "confirmed",
    order_processing: "confirmed",
    order_shipped: "shipped",
    order_delivered: "delivered",
    order_completed: "delivered",
    order_cancelled: "cancelled",
    order_returned: "returned",
    order_refunded: "refunded",
    order_partially_refunded: "partially_refunded",
};

/** The one status word a buyer sees for an order ("On its way"), in English. */
export function customerOrderStatusLabel(word: BuyerOrderStatusWord): string {
    return BUYER_ORDER_STATUS_WORDS_EN[word];
}

const SHIPMENT_STATUS_LABELS: Record<string, string> = {
    picked_up: "On its way",
    in_transit: "On its way",
    out_for_delivery: "Out for delivery",
    delivered: "Delivered",
    partial_delivered: "Partly delivered",
    delivery_failed: "Delivery attempt failed",
    returning: "On its way back to the store",
    pickup_failed: "Delayed",
    on_hold: "Delayed",
    returned: "Returned to the store",
    cancelled: "Cancelled",
};

/** A courier status in buyer words; booking and sync states read "Booked with courier". */
export function customerShipmentStatusLabel(status: string): string {
    return SHIPMENT_STATUS_LABELS[status] ?? "Booked with courier";
}

export interface CustomerOrderProgress {
    steps: Array<{ key: CustomerOrderStep; label: string; done: boolean; happenedAt: string | null }>;
    /** Set when the order left the normal path (coming back, cancelled, returned, refunded). */
    outcome: { key: CustomerOrderMilestone; label: string; happenedAt: string | null } | null;
}

export interface CustomerOrderTrackingInput {
    order: { id: string; status: string; fulfillmentStatus?: string | null; comingBack?: number | boolean; createdAt: number | null };
    statusEvents: Array<{ notificationType: string; createdAt: number | null }>;
    shipments: Array<{ createdAt: string | null; providerName: string | null; courierName: string | null }>;
    payments: Array<{ id: string; status: string; createdAt: string | null; updatedAt: string | null }>;
    refunds: BuyerRefund[];
    requests: Array<{
        id: string;
        type: string;
        status: string;
        label: string;
        reason: string;
        submittedAt: string | null;
        resolvedAt: string | null;
        updatedAt: string | null;
        createdAt: string | null;
    }>;
}

/** Buyers read the store email's word, "declined"; the dashboard keeps "Rejected". */
export function customerSupportRequestView(request: OrderSupportRequestView): OrderSupportRequestView {
    return request.status === "rejected"
        ? { ...request, label: `${CUSTOMER_REQUEST_ACTION_COPY[request.type].label} declined` }
        : request;
}

const PAYMENT_EVENT_LABELS: Record<string, string> = {
    confirmed: "Payment received",
    failed: "Payment didn't go through",
};

/**
 * One step tracker (placed, confirmed, on its way, delivered) plus a short
 * dated list of what happened, newest first, in buyer words only.
 */
export function buildCustomerOrderTracking(input: CustomerOrderTrackingInput): {
    progress: CustomerOrderProgress;
    timeline: CustomerOrderDetailTimelineEvent[];
} {
    const reachedAt = new Map<CustomerOrderMilestone, string>();
    const reach = (milestone: CustomerOrderMilestone, at: string | null) => {
        const known = reachedAt.get(milestone);
        if (at && (!known || at < known)) reachedAt.set(milestone, at);
    };
    reach("placed", timestampToIso(input.order.createdAt));
    for (const event of input.statusEvents) {
        const milestone = NOTIFICATION_MILESTONE[event.notificationType];
        if (milestone) reach(milestone, timestampToIso(event.createdAt));
    }
    if (!reachedAt.has("shipped")) {
        reach("shipped", input.shipments.map((shipment) => shipment.createdAt).filter(Boolean).sort()[0] ?? null);
    }
    // One courier carried it, or none is named: two parcels' couriers did not both leave at that time.
    const couriers = new Set(input.shipments.map((shipment) => shipment.providerName || shipment.courierName));
    const courier = couriers.size === 1 ? [...couriers][0] : null;

    // An order sent in parts stays confirmed until the last one leaves; the buyer's first parcel is on its way (unless it comes back).
    const partSent = !Number(input.order.comingBack ?? 0) && input.order.fulfillmentStatus === "partial" && input.order.status === "confirmed" && input.shipments.length > 0 && reachedAt.has("shipped");
    const current = partSent ? "shipped" : orderMilestone(input.order);
    // A customer's return that brought the whole order back is told as the return's arrival.
    if (current === "returned" && !reachedAt.has("returned")) {
        reach("returned", timestampToIso(input.statusEvents.find((event) => event.notificationType === "return_received")?.createdAt ?? null));
    }
    const stepIndex = CUSTOMER_ORDER_STEPS.indexOf(current as CustomerOrderStep);
    const reachedIndex = stepIndex >= 0
        ? stepIndex
        : Math.max(...CUSTOMER_ORDER_STEPS.map((step, index) => reachedAt.has(step) ? index : 0));
    const progress: CustomerOrderProgress = {
        steps: CUSTOMER_ORDER_STEPS.map((key, index) => ({
            key,
            label: MILESTONE_COPY[key].label,
            done: index <= reachedIndex,
            happenedAt: index <= reachedIndex ? reachedAt.get(key) ?? null : null,
        })),
        outcome: stepIndex >= 0
            ? null
            : { key: current, label: MILESTONE_COPY[current].label, happenedAt: reachedAt.get(current) ?? null },
    };

    let timeline: CustomerOrderDetailTimelineEvent[] = [...reachedAt].map(([milestone, happenedAt]) => ({
        id: `order:${input.order.id}:${milestone}`,
        type: "order" as const,
        status: milestone,
        label: MILESTONE_COPY[milestone].label,
        happenedAt,
        details: milestone === "shipped" && courier
            ? `With ${courier}.`
            : MILESTONE_COPY[milestone].details,
    }));
    for (const payment of input.payments) {
        const label = PAYMENT_EVENT_LABELS[payment.status];
        if (!label) continue;
        timeline.push({
            id: `payment:${payment.id}`,
            type: "payment",
            status: payment.status,
            label,
            happenedAt: payment.updatedAt ?? payment.createdAt,
            details: null,
        });
    }
    for (const { id, status, label, happenedAt, amount, currency, items } of input.refunds) {
        timeline.push({ id: `refund:${id}`, type: "refund", status, label, happenedAt, details: null, amount, currency, items });
    }
    for (const request of input.requests) {
        // A decided request is dated by the decision, an open one by the ask.
        const decidedAt = request.status === "submitted" ? null : request.resolvedAt ?? request.updatedAt;
        timeline.push({
            id: `request:${request.id}`,
            type: "request",
            requestType: request.type,
            status: request.status,
            label: request.label,
            happenedAt: decidedAt ?? request.submittedAt ?? request.createdAt,
            details: request.reason,
        });
    }
    // Each refund says what the order's own "Refunded" says, and how much.
    if (input.refunds.some((refund) => refund.status === "settled")) {
        timeline = timeline.filter((event) => event.type !== "order" || (event.status !== "refunded" && event.status !== "partially_refunded"));
    }
    timeline.sort((a, b) => (b.happenedAt ?? "").localeCompare(a.happenedAt ?? ""));
    return { progress, timeline };
}

const CUSTOMER_CLOSED_BALANCE_ORDER_STATUSES = [
    OrderStatus.CANCELLED,
    OrderStatus.REFUNDED,
    OrderStatus.RETURNED,
] as const;
const CUSTOMER_CLOSED_BALANCE_ORDER_STATUS_SET = new Set<string>(CUSTOMER_CLOSED_BALANCE_ORDER_STATUSES);

const CUSTOMER_CLOSED_BALANCE_PAYMENT_STATUSES = [
    PaymentStatus.PARTIALLY_REFUNDED,
    PaymentStatus.REFUNDED,
] as const;
const CUSTOMER_CLOSED_BALANCE_PAYMENT_STATUS_SET = new Set<string>(CUSTOMER_CLOSED_BALANCE_PAYMENT_STATUSES);

type CustomerOrderMoneyState = {
    status: string;
    paymentStatus: string;
    balanceDueMinor: number;
};

type CustomerOrdersCursor = {
    createdAt: number;
    id: string;
};

export type CustomerOrdersPageOptions = {
    cursor?: string;
    limit?: number;
};

const CUSTOMER_ORDERS_DEFAULT_LIMIT = 50;
const CUSTOMER_ORDERS_MAX_LIMIT = 50;
const CUSTOMER_ORDER_CURSOR_SEPARATOR = "~";

export function encodeCustomerOrdersCursor(order: { createdAt: number | null | undefined; id: string }): string | null {
    if (!order.createdAt || !Number.isFinite(Number(order.createdAt))) return null;
    return `${Math.floor(Number(order.createdAt))}${CUSTOMER_ORDER_CURSOR_SEPARATOR}${encodeURIComponent(order.id)}`;
}

export function decodeCustomerOrdersCursor(cursor: string | undefined): CustomerOrdersCursor | null {
    const trimmed = cursor?.trim();
    if (!trimmed) return null;

    const separatorIndex = trimmed.indexOf(CUSTOMER_ORDER_CURSOR_SEPARATOR);
    if (separatorIndex <= 0 || separatorIndex === trimmed.length - 1) {
        throw new ValidationError("Invalid order-history cursor.");
    }

    const createdAt = Number(trimmed.slice(0, separatorIndex));
    const encodedId = trimmed.slice(separatorIndex + 1);
    let id: string;
    try {
        id = decodeURIComponent(encodedId);
    } catch {
        throw new ValidationError("Invalid order-history cursor.");
    }

    if (!Number.isInteger(createdAt) || createdAt <= 0 || !id) {
        throw new ValidationError("Invalid order-history cursor.");
    }

    return { createdAt, id };
}

function normalizeCustomerOrdersLimit(limit: number | undefined): number {
    if (!Number.isFinite(Number(limit))) return CUSTOMER_ORDERS_DEFAULT_LIMIT;
    return Math.min(Math.max(Math.floor(Number(limit)), 1), CUSTOMER_ORDERS_MAX_LIMIT);
}

/** The balance a buyer still owes, in minor units; closed or failed orders owe nothing. */
export function getCustomerVisibleBalanceDueMinor(order: CustomerOrderMoneyState): number {
    if (
        CUSTOMER_CLOSED_BALANCE_ORDER_STATUS_SET.has(order.status) ||
        CUSTOMER_CLOSED_BALANCE_PAYMENT_STATUS_SET.has(order.paymentStatus) ||
        (
            order.paymentStatus === PaymentStatus.FAILED &&
            order.status !== OrderStatus.INCOMPLETE
        )
    ) {
        return 0;
    }

    return Math.max(0, order.balanceDueMinor);
}

/**
 * The columns a buyer's view of an order is decided from beyond its status,
 * payment and money (`buyerOrderFacts`): what disputes took or hold open,
 * what was refunded, and whether its parcels are on their way back.
 */
export function buyerOrderViewSelection() {
    const outerOrderId = sql`${orders.id}`;
    return {
        disputedMinor: orders.disputedMinor,
        // Through payment_disputes(order_id): an order has few disputes.
        disputeOpen: sql<number>`EXISTS (
            SELECT 1 FROM ${paymentDisputes}
            WHERE ${paymentDisputes.orderId} = ${outerOrderId} AND ${paymentDisputes.status} IN ('needs_response', 'under_review')
        )`.mapWith(Number),
        refundedMinor: sql<number>`COALESCE((
            SELECT SUM(${orderPayments.amountMinor}) FROM ${orderPayments}
            WHERE ${orderPayments.orderId} = ${outerOrderId}
              AND ${orderPayments.paymentType} = 'refund'
              AND ${orderPayments.status} = ${PaymentRecordStatus.REFUNDED}
              AND NOT ${setAsideRowSql()}
        ), 0)`.mapWith(Number),
        // 1 when every parcel the courier still has is on its way back: nothing is coming to the buyer.
        comingBack: sql<number>`COALESCE((
            SELECT MIN(CASE WHEN ${deliveryShipments.status} = ${ShipmentStatus.RETURNING} THEN 1 ELSE 0 END) FROM ${deliveryShipments}
            WHERE ${deliveryShipments.orderId} = ${outerOrderId} AND ${notInArray(deliveryShipments.status, [...SETTLED_SHIPMENT_STATUSES])}
        ), 0)`.mapWith(Number),
    };
}

export interface BuyerOrderFactsRow {
    status: string;
    fulfillmentStatus: string;
    paymentStatus: string;
    paymentMethod: string | null;
    paymentTermsDays: number | null;
    shippingMethodKind: string | null;
    requiresShipping: boolean | null;
    paidAmountMinor: number;
    disputedMinor: number;
    disputeOpen: number | boolean;
    refundedMinor: number;
    /** 1 when every parcel the courier still has is on its way back (`buyerOrderViewSelection`). */
    comingBack: number;
    /** 1 once an unpaid checkout's hold is over (`checkoutHoldExpiredSql`). */
    holdExpired: number;
    /** When staff said a pickup order is ready to collect. */
    pickupReadyAt: Date | number | null;
}

/** An order row's facts for `buyerOrderView` (amounts in minor units). */
export function buyerOrderFacts(order: BuyerOrderFactsRow): BuyerOrderFacts {
    return {
        status: order.status,
        fulfillmentStatus: order.fulfillmentStatus,
        paymentStatus: order.paymentStatus,
        paymentMethod: order.paymentMethod,
        shippingMethodKind: order.shippingMethodKind,
        requiresShipping: order.requiresShipping,
        paidAmount: order.paidAmountMinor,
        refundedAmount: Number(order.refundedMinor) || 0,
        disputedAmount: Number(order.disputedMinor) || 0,
        disputeOpen: Boolean(Number(order.disputeOpen)),
        // An incomplete checkout still takes its payment until its hold is over.
        checkoutOpen: order.status === OrderStatus.INCOMPLETE && Number(order.holdExpired) !== 1,
        pickupReady: order.pickupReadyAt != null,
        comingBack: Boolean(Number(order.comingBack)),
        onlinePayment: isOnlinePaymentMethod(order.paymentMethod),
        paidLater: order.paymentMethod === "net_terms" || order.paymentTermsDays !== null,
    };
}

export function customerAccountOrderVisibilityCondition(customerId: string): SQL {
    return and(
        customerAccountOwnershipCondition(customerId),
        isNull(orders.deletedAt),
    )!;
}

// ─────────────────────────────────────────
// Customer Orders (storefront)
// ─────────────────────────────────────────

export async function getCustomerOrders(
    db: Database,
    customerId: string,
    options: CustomerOrdersPageOptions = {},
) {
    // The customer profile and its default address (one statement).
    const dbCustomer = await db
        .select({ customer: customers, address: customerAddresses })
        .from(customers)
        .leftJoin(customerAddresses, and(eq(customerAddresses.customerId, customers.id), eq(customerAddresses.isDefault, true)))
        .where(eq(customers.id, customerId))
        .get();

    const customerProfile = dbCustomer
        ? {
            id: dbCustomer.customer.id,
            name: dbCustomer.customer.name || "Customer",
            email: dbCustomer.customer.email || "",
            phone: dbCustomer.customer.phone || "",
            defaultAddress: dbCustomer.address ? customerAddressFromRow(dbCustomer.address) : null,
        }
        : null;

    const orderListLimit = normalizeCustomerOrdersLimit(options.limit);
    const cursor = decodeCustomerOrdersCursor(options.cursor);
    const orderWhereConditions: SQL[] = [
        customerAccountOrderVisibilityCondition(customerId),
    ];
    if (cursor) {
        orderWhereConditions.push(sql`(
            CAST(${orders.createdAt} AS INTEGER) < ${cursor.createdAt}
            OR (
                CAST(${orders.createdAt} AS INTEGER) = ${cursor.createdAt}
                AND ${orders.id} < ${cursor.id}
            )
        )`);
    }

    const customerOrdersQuery = db
        .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            invoiceNumber: orders.invoiceNumber,
            status: orders.status,
            ...orderMoneySelection(orders),
            currencyCode: orders.currencyCode,
            subtotalAmountMinor: orders.subtotalAmountMinor,
            shippingMethodId: orders.shippingMethodId,
            shippingMethodName: orders.shippingMethodName,
            shippingMethodDescription: orders.shippingMethodDescription,
            shippingMethodBaseAmountMinor: orders.shippingMethodBaseAmountMinor,
            shippingFeeWaived: orders.shippingFeeWaived,
            taxAmountMinor: orders.taxAmountMinor,
            taxLabel: orders.taxLabel,
            pricesIncludeTax: orders.pricesIncludeTax,
            paymentStatus: orders.paymentStatus,
            paymentMethod: orders.paymentMethod,
            paymentTermsDays: orders.paymentTermsDays,
            fulfillmentStatus: orders.fulfillmentStatus,
            expectedDelivery: orders.expectedDelivery,
            ...orderShippingAddressSelection(orders),
            requiresShipping: orders.requiresShipping,
            shippingMethodKind: orders.shippingMethodKind,
            pickupReadyAt: orders.pickupReadyAt,
            notes: orders.notes,
            ...buyerOrderViewSelection(),
            holdExpired: checkoutHoldExpiredSql(),
            createdAt: sql<number>`CAST(${orders.createdAt} AS INTEGER)`
        })
        .from(orders)
        .where(and(...orderWhereConditions))
        .orderBy(desc(orders.createdAt), desc(orders.id))
        .limit(orderListLimit + 1);

    // The account's counts and spend are the account summary's (`readAccountOrderTotals`):
    // a page of history never walks the rest of it.
    const customerOrdersWithLookahead = await customerOrdersQuery.all() as unknown as
        Array<{
            id: string;
            orderNumber: number | null;
            invoiceNumber: number | null;
            status: string;
            currencyCode: string;
            currencyDecimalPlaces: number;
            totalAmountMinor: number;
            shippingAmountMinor: number;
            discountAmountMinor: number;
            paidAmountMinor: number;
            balanceDueMinor: number;
            shippingMethodId: string | null;
            shippingMethodName: string | null;
            shippingMethodDescription: string | null;
            shippingMethodBaseAmountMinor: number | null;
            shippingFeeWaived: boolean | null;
            paymentStatus: string;
            paymentMethod: string;
            paymentTermsDays: number | null;
            fulfillmentStatus: string;
            expectedDelivery: string | null;
            requiresShipping: boolean;
            shippingMethodKind: "delivery" | "pickup" | null;
            notes: string | null;
            disputedMinor: number;
            disputeOpen: number;
            refundedMinor: number;
            comingBack: number;
            holdExpired: number;
            pickupReadyAt: Date | null;
            createdAt: number | null;
        } & OrderShippingAddressFields>;

    const customerOrders = customerOrdersWithLookahead.slice(0, orderListLimit);
    const hasMore = customerOrdersWithLookahead.length > orderListLimit;
    const nextCursor = hasMore ? encodeCustomerOrdersCursor(customerOrders[customerOrders.length - 1]!) : null;
    // Fetch items for all orders in one batch
    const orderIds = customerOrders.map((o) => o.id);
    const itemsByOrder = new Map<string, CustomerOrderListItem[]>();
    const latestShipmentByOrder = new Map<string, CustomerOrderShipmentSummary>();
    const openRequestTypeByOrder = new Map<string, string>();

    if (orderIds.length > 0) {
        const [allItems, allShipments, openRequests] = await db.batch([
            db
                .select({
                    id: orderItems.id,
                    orderId: orderItems.orderId,
                    productId: orderItems.productId,
                    variantId: orderItems.variantId,
                    quantity: orderItems.quantity,
                    unitPriceMinor: orderItems.unitPriceMinor,
                    ...buyerLineNames(),
                    productSlug: products.slug,
                    productImageObjectKey: publishedMediaObjectKey(),
                    productImageStatus: media.status,
                    properties: orderItems.properties,
                })
                .from(orderItems)
                .leftJoin(products, eq(products.id, orderItems.productId))
                .leftJoin(media, eq(media.id, orderItems.productImageMediaId))
                .where(sql`${orderItems.orderId} IN ${orderIds}`),
            db
                .select({
                    id: deliveryShipments.id,
                    orderId: deliveryShipments.orderId,
                    providerType: deliveryShipments.providerType,
                    providerName: deliveryProviders.name,
                    status: deliveryShipments.status,
                    rawStatus: deliveryShipments.rawStatus,
                    trackingId: deliveryShipments.trackingId,
                    trackingUrl: deliveryShipments.trackingUrl,
                    courierName: deliveryShipments.courierName,
                    lastChecked: sql<number>`CAST(${deliveryShipments.lastChecked} AS INTEGER)`,
                    updatedAt: sql<number>`CAST(${deliveryShipments.updatedAt} AS INTEGER)`,
                    createdAt: sql<number>`CAST(${deliveryShipments.createdAt} AS INTEGER)`,
                })
                .from(deliveryShipments)
                .leftJoin(deliveryProviders, eq(deliveryProviders.id, deliveryShipments.providerId))
                .where(sql`${deliveryShipments.orderId} IN ${orderIds}`)
                .orderBy(desc(deliveryShipments.createdAt)),
            // A request holds its active key only while it is open.
            db
                .select({ orderId: orderSupportRequests.orderId, type: orderSupportRequests.type })
                .from(orderSupportRequests)
                .where(and(
                    inArray(orderSupportRequests.orderId, orderIds),
                    isNotNull(orderSupportRequests.activeKey),
                )),
        ] as Parameters<Database["batch"]>[0]) as [
            Array<CustomerOrderListItem & {
                productImageObjectKey: string | null;
                productImageStatus: string | null;
            }>,
            Array<{
                id: string;
                orderId: string;
                providerType: string;
                providerName: string | null;
                status: string;
                rawStatus: string | null;
                trackingId: string | null;
                trackingUrl: string | null;
                courierName: string | null;
                lastChecked: number | null;
                updatedAt: number | null;
                createdAt: number | null;
            }>,
            Array<{ orderId: string; type: string }>,
        ];

        for (const request of openRequests) openRequestTypeByOrder.set(request.orderId, request.type);

        for (const { productImageObjectKey, productImageStatus, ...item } of allItems) {
            const list = itemsByOrder.get(item.orderId) || [];
            list.push({
                ...item,
                productImage: historicalOrderImageUrl(
                    productImageObjectKey,
                    productImageStatus,
                ),
            });
            itemsByOrder.set(item.orderId, list);
        }

        for (const shipment of allShipments) {
            if (latestShipmentByOrder.has(shipment.orderId)) continue;
            latestShipmentByOrder.set(shipment.orderId, {
                id: shipment.id,
                providerType: shipment.providerType,
                providerName: shipment.providerName,
                status: shipment.status,
                statusLabel: customerShipmentStatusLabel(shipment.status),
                rawStatus: shipment.rawStatus,
                trackingId: shipment.trackingId,
                trackingUrl: shipment.trackingUrl,
                courierName: shipment.courierName,
                lastChecked: timestampToIso(shipment.lastChecked),
                updatedAt: timestampToIso(shipment.updatedAt),
                createdAt: timestampToIso(shipment.createdAt),
            });
        }
    }

    // Format response
    const formattedOrders = customerOrders.map(({ disputedMinor, disputeOpen, refundedMinor, comingBack, paymentTermsDays, holdExpired, pickupReadyAt, ...order }) => {
        const buyerView = buyerOrderView(buyerOrderFacts({ ...order, paymentTermsDays, disputedMinor, disputeOpen, refundedMinor, comingBack, holdExpired, pickupReadyAt }), "account");
        return {
        ...order,
        ...orderMoneyAmounts(order),
        statusLabel: customerOrderStatusLabel(buyerView.status),
        buyerView,
        balanceDue: fromMinor(getCustomerVisibleBalanceDueMinor(order), order.currencyDecimalPlaces),
        createdAt: order.createdAt
            ? new Date(order.createdAt * 1000).toISOString()
            : null,
        openSupportRequestType: openRequestTypeByOrder.get(order.id) ?? null,
        latestShipment: latestShipmentByOrder.get(order.id) ?? null,
        // A kit's item split into two lines is one row (`foldBuyerOrderLines`); a row keeps its bundle, so a card counts one bundle once.
        items: foldBuyerOrderLines(itemsByOrder.get(order.id) || []).map(({
            id: _id, orderId: _orderId, properties: _properties, lineIds: _lineIds, addOns: _addOns, unitPriceMinor, unitsTotalMinor, ...item
        }) => ({
            ...item,
            price: buyerLineUnitPrice({ unitPriceMinor, unitsTotalMinor, quantity: item.quantity }, order.currencyDecimalPlaces),
        })),
        };
    });

    return {
        orders: formattedOrders,
        customerProfile,
        pagination: {
            limit: orderListLimit,
            returned: formattedOrders.length,
            hasMore,
            nextCursor,
        },
    };
}

export async function getCustomerOwnedOrderForDetail(
    db: Database,
    customerId: string,
    orderId: string,
) {
    const order = await db
        .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            invoiceNumber: orders.invoiceNumber,
            status: orders.status,
            ...orderMoneySelection(orders),
            currencyCode: orders.currencyCode,
            shopCurrency: orders.shopCurrency,
            fxLockedUntil: orders.fxLockedUntil,
            version: orders.version,
            subtotalAmountMinor: orders.subtotalAmountMinor,
            shippingMethodId: orders.shippingMethodId,
            shippingMethodName: orders.shippingMethodName,
            shippingMethodDescription: orders.shippingMethodDescription,
            shippingMethodBaseAmountMinor: orders.shippingMethodBaseAmountMinor,
            shippingFeeWaived: orders.shippingFeeWaived,
            taxAmountMinor: orders.taxAmountMinor,
            taxLabel: orders.taxLabel,
            pricesIncludeTax: orders.pricesIncludeTax,
            paymentStatus: orders.paymentStatus,
            paymentMethod: orders.paymentMethod,
            paymentTermsDays: orders.paymentTermsDays,
            paymentDueAt: orders.paymentDueAt,
            deletedAt: orders.deletedAt,
            shipmentClaimId: orders.shipmentClaimId,
            shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
            fulfillmentStatus: orders.fulfillmentStatus,
            expectedDelivery: orders.expectedDelivery,
            customerName: orders.customerName,
            customerPhone: orders.customerPhone,
            ...orderShippingAddressSelection(orders),
            requiresShipping: orders.requiresShipping,
            shippingMethodKind: orders.shippingMethodKind,
            pickupAddress: orders.pickupAddress,
            pickupHours: orders.pickupHours,
            pickupReadyAt: orders.pickupReadyAt,
            notes: orders.notes,
            attributes: orders.attributes,
            createdAt: sql<number>`CAST(${orders.createdAt} AS INTEGER)`,
            updatedAt: sql<number>`CAST(${orders.updatedAt} AS INTEGER)`,
            holdExpired: checkoutHoldExpiredSql(),
            paymentHeld: paymentHeldSql(orderId),
            // Whether the order may take a deposit plan (payment recovery), in this statement.
            lineTypes: orderLineTypesSql(),
            returnedMinor: returnedNotChargedMinorSql(),
            ...buyerOrderViewSelection(),
        })
        .from(orders)
        .where(and(
            eq(orders.id, orderId),
            customerAccountOrderVisibilityCondition(customerId),
        ))
        .get();

    if (!order) {
        throw new NotFoundError("Order not found");
    }

    return order;
}

export type CustomerOwnedOrderForDetail = Awaited<ReturnType<typeof getCustomerOwnedOrderForDetail>>;

/** The order as the payment session route reads it, from an account or receipt read that selected its columns. */
export function getCustomerPaymentSessionOrderForDetail(order: Pick<CustomerOwnedOrderForDetail,
    | "id" | "totalAmountMinor" | "currencyCode" | "shopCurrency" | "fxLockedUntil" | "version"
    | "currencyDecimalPlaces" | "status" | "paymentStatus" | "paidAmountMinor" | "balanceDueMinor"
    | "deletedAt" | "paymentMethod" | "shipmentClaimId" | "shipmentClaimExpiresAt" | "lineTypes" | "holdExpired" | "paymentHeld"
>) {
    return {
        id: order.id,
        totalAmountMinor: order.totalAmountMinor,
        currencyCode: order.currencyCode,
        shopCurrency: order.shopCurrency,
        fxLockedUntil: order.fxLockedUntil,
        version: order.version,
        currencyDecimalPlaces: order.currencyDecimalPlaces,
        status: order.status,
        paymentStatus: order.paymentStatus,
        paidAmountMinor: order.paidAmountMinor,
        balanceDueMinor: order.balanceDueMinor,
        deletedAt: order.deletedAt,
        paymentMethod: order.paymentMethod,
        shipmentClaimId: order.shipmentClaimId,
        shipmentClaimExpiresAt: order.shipmentClaimExpiresAt,
        fulfillmentTypes: parseOrderLineTypes(order.lineTypes),
        // An unpaid checkout past its longest hold (the database's clock): no new session.
        holdExpired: order.holdExpired,
        paymentHeld: order.paymentHeld,
    };
}

/** A courier tracking link a buyer may follow: http(s) only. */
function buyerTrackingUrl(value: string | null): string | null {
    if (!value) return null;
    try {
        const url = new URL(value);
        return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
    } catch {
        return null;
    }
}

/**
 * Where an order is, for the tracked-order view of the receipt: the same step
 * tracker and dated timeline as the account order page, plus each parcel's
 * courier and tracking reference. The caller has already proved the viewer.
 */
export async function getBuyerOrderTracking(
    db: Database,
    order: CustomerOrderTrackingInput["order"],
) {
    const [shipments, payments, statusEvents, { refunds }, requests] = await Promise.all([
        db
            .select({
                providerName: deliveryProviders.name,
                courierName: deliveryShipments.courierName,
                itemsJson: parcelItemsSql(),
                status: deliveryShipments.status,
                trackingId: deliveryShipments.trackingId,
                trackingUrl: deliveryShipments.trackingUrl,
                createdAt: sql<number>`CAST(${deliveryShipments.createdAt} AS INTEGER)`,
            })
            .from(deliveryShipments)
            .leftJoin(deliveryProviders, eq(deliveryProviders.id, deliveryShipments.providerId))
            .where(eq(deliveryShipments.orderId, order.id))
            .orderBy(desc(deliveryShipments.createdAt)),
        db
            .select({
                id: orderPayments.id,
                status: orderPayments.status,
                createdAt: sql<number>`CAST(${orderPayments.createdAt} AS INTEGER)`,
                updatedAt: sql<number>`CAST(${orderPayments.updatedAt} AS INTEGER)`,
            })
            .from(orderPayments)
            .where(eq(orderPayments.orderId, order.id)),
        db
            .select({
                notificationType: notificationOutbox.notificationType,
                createdAt: notificationOutbox.createdAt,
            })
            .from(notificationOutbox)
            .where(eq(notificationOutbox.orderId, order.id)),
        listBuyerRefunds(db, order.id),
        listOrderSupportRequests(db, order.id),
    ]);

    const { progress, timeline } = buildCustomerOrderTracking({
        order,
        statusEvents,
        shipments: shipments.map((shipment) => ({ ...shipment, createdAt: timestampToIso(shipment.createdAt) })),
        payments: payments.map((payment) => ({
            ...payment,
            createdAt: timestampToIso(payment.createdAt),
            updatedAt: timestampToIso(payment.updatedAt),
        })),
        refunds,
        requests: requests.map(customerSupportRequestView),
    });

    return {
        tracking: {
            progress,
            timeline,
            shipments: shipments.map((shipment) => ({
                status: shipment.status,
                statusLabel: customerShipmentStatusLabel(shipment.status),
                courierName: shipment.courierName?.trim() || shipment.providerName?.trim() || null,
                trackingId: shipment.trackingId?.trim() || null,
                trackingUrl: buyerTrackingUrl(shipment.trackingUrl),
                items: readParcelItems(shipment.itemsJson),
            })),
        },
        // A refund to the buyer is in flight (the buyer view's `refundOnItsWay`).
        refundInFlight: refunds.some((refund) => refund.active),
    };
}

export async function getCustomerOrderDetail(
    db: Database,
    customerId: string,
    orderId: string,
) {
    const order = await getCustomerOwnedOrderForDetail(db, customerId, orderId);
    return getCustomerOrderDetailForOrder(db, order);
}

export async function getCustomerOrderDetailForOrder(
    db: Database,
    order: CustomerOwnedOrderForDetail,
    /** The reader's language: add-on rows folded past the summary's bound read the neutral label in it. */
    language: string | null = null,
) {
    const orderId = order.id;

    const [batchedRows, { attempts: refundAttemptViews, refunds }, supportRequestRows, customerRequestPolicy] = await Promise.all([
        db.batch([
        db
            .select(buildCustomerOrderItemDetailProjection())
            .from(orderItems)
            .leftJoin(products, eq(products.id, orderItems.productId))
            .leftJoin(media, eq(media.id, orderItems.productImageMediaId))
            .where(eq(orderItems.orderId, orderId)),
        db
            .select({
                id: deliveryShipments.id,
                providerType: deliveryShipments.providerType,
                providerName: deliveryProviders.name,
                status: deliveryShipments.status,
                rawStatus: deliveryShipments.rawStatus,
                trackingId: deliveryShipments.trackingId,
                trackingUrl: deliveryShipments.trackingUrl,
                courierName: deliveryShipments.courierName,
                itemsJson: parcelItemsSql(),
                note: deliveryShipments.note,
                shipmentAmountMinor: deliveryShipments.shipmentAmountMinor,
                isFinalShipment: deliveryShipments.isFinalShipment,
                lastChecked: sql<number>`CAST(${deliveryShipments.lastChecked} AS INTEGER)`,
                updatedAt: sql<number>`CAST(${deliveryShipments.updatedAt} AS INTEGER)`,
                createdAt: sql<number>`CAST(${deliveryShipments.createdAt} AS INTEGER)`,
            })
            .from(deliveryShipments)
            .leftJoin(deliveryProviders, eq(deliveryProviders.id, deliveryShipments.providerId))
            .where(eq(deliveryShipments.orderId, orderId))
            .orderBy(desc(deliveryShipments.createdAt)),
        db
            .select({
                id: orderPayments.id,
                amountMinor: orderPayments.amountMinor,
                currency: orderPayments.currency,
                paymentMethod: orderPayments.paymentMethod,
                paymentType: orderPayments.paymentType,
                status: orderPayments.status,
                codReceiptUrl: orderPayments.codReceiptUrl,
                createdAt: sql<number>`CAST(${orderPayments.createdAt} AS INTEGER)`,
                updatedAt: sql<number>`CAST(${orderPayments.updatedAt} AS INTEGER)`,
            })
            .from(orderPayments)
            .where(eq(orderPayments.orderId, orderId))
            .orderBy(desc(orderPayments.createdAt)),
        db
            .select({
                totalAmountMinor: paymentPlans.totalAmountMinor,
                depositAmountMinor: paymentPlans.depositAmountMinor,
                balanceDueMinor: paymentPlans.balanceDueMinor,
                balanceDueDate: paymentPlans.balanceDueDate,
                status: paymentPlans.status,
                depositPaidAt: sql<number>`CAST(${paymentPlans.depositPaidAt} AS INTEGER)`,
                balancePaidAt: sql<number>`CAST(${paymentPlans.balancePaidAt} AS INTEGER)`,
                createdAt: sql<number>`CAST(${paymentPlans.createdAt} AS INTEGER)`,
                updatedAt: sql<number>`CAST(${paymentPlans.updatedAt} AS INTEGER)`,
            })
            .from(paymentPlans)
            .where(eq(paymentPlans.orderId, orderId))
            .limit(1),
        db
            .select({
                codStatus: codTracking.codStatus,
                deliveryAttempts: codTracking.deliveryAttempts,
                failureReason: codTracking.failureReason,
                collectedAmountMinor: codTracking.collectedAmountMinor,
                receiptUrl: codTracking.receiptUrl,
                lastAttemptAt: sql<number>`CAST(${codTracking.lastAttemptAt} AS INTEGER)`,
                collectedAt: sql<number>`CAST(${codTracking.collectedAt} AS INTEGER)`,
                updatedAt: sql<number>`CAST(${codTracking.updatedAt} AS INTEGER)`,
            })
            .from(codTracking)
            .where(eq(codTracking.orderId, orderId))
            .limit(1),
        db
            .select({
                notificationType: notificationOutbox.notificationType,
                createdAt: notificationOutbox.createdAt,
            })
            .from(notificationOutbox)
            .where(eq(notificationOutbox.orderId, orderId)),
        ] as Parameters<Database["batch"]>[0]),
        listBuyerRefunds(db, orderId),
        listOrderSupportRequests(db, orderId),
        getCustomerRequestPolicy(db),
    ]);
    const supportRequests = supportRequestRows.map(customerSupportRequestView);
    // A second wave keeps this read within six simultaneous D1 connections.
    const [fulfillments, conversationId] = await Promise.all([
        listBuyerOrderFulfilments(db, orderId),
        findOrderConversationId(db, orderId),
    ]);

    const [items, shipments, payments, plans, codRows, statusEvents] = batchedRows as [
        Array<{
            id: string;
            productId: string;
            variantId: string | null;
            quantity: number;
            productName: string | null;
            productSlug: string | null;
            productImageObjectKey: string | null;
            productImageStatus: string | null;
            variantLabel: string | null;
            fulfillmentStatus: string;
            unitPriceMinor: number;
            lineSubtotalMinor: number;
            discountAmountMinor: number;
            taxableAmountMinor: number;
            taxAmountMinor: number;
            fulfillmentType: string;
            fulfilledQuantity: number;
            fulfillableQuantity: number;
            properties: string | null;
            propertiesPriceMinor: number;
            baseUnitPriceMinor: number | null;
            createdAt: number | null;
        }>,
        Array<{
            id: string;
            providerType: string;
            providerName: string | null;
            status: string;
            rawStatus: string | null;
            trackingId: string | null;
            trackingUrl: string | null;
            courierName: string | null;
            note: string | null;
            shipmentAmountMinor: number | null;
            itemsJson: string | null;
            isFinalShipment: boolean;
            lastChecked: number | null;
            updatedAt: number | null;
            createdAt: number | null;
        }>,
        Array<{
            id: string;
            amountMinor: number;
            currency: string;
            paymentMethod: string;
            paymentType: string;
            status: string;
            codReceiptUrl: string | null;
            createdAt: number | null;
            updatedAt: number | null;
        }>,
        Array<{
            totalAmountMinor: number;
            depositAmountMinor: number;
            balanceDueMinor: number;
            balanceDueDate: string | null;
            status: string;
            depositPaidAt: number | null;
            balancePaidAt: number | null;
            createdAt: number | null;
            updatedAt: number | null;
        }>,
        Array<{
            codStatus: string;
            deliveryAttempts: number;
            failureReason: string | null;
            collectedAmountMinor: number | null;
            receiptUrl: string | null;
            lastAttemptAt: number | null;
            collectedAt: number | null;
            updatedAt: number | null;
        }>,
        Array<{ notificationType: string; createdAt: number | null }>,
    ];

    const amount = (minor: number) => fromMinor(minor, order.currencyDecimalPlaces);
    const optionalAmount = (minor: number | null) => minor === null ? null : amount(minor);
    // A kit's item split into two lines is one row (`foldBuyerOrderLines`); its bundle counts the kits over both.
    const formattedItems = foldBuyerOrderLines(items, {
        sum: ["lineSubtotalMinor", "discountAmountMinor", "taxableAmountMinor", "taxAmountMinor", "fulfilledQuantity", "fulfillableQuantity"],
        perUnit: ["baseUnitPriceMinor"],
    }).map(({
        productImageObjectKey,
        productImageStatus,
        fulfillmentType,
        fulfilledQuantity,
        properties,
        propertiesPriceMinor,
        baseUnitPriceMinor,
        unitsTotalMinor,
        bundle,
        addOns,
        ...item
    }) => {
        const facts = presentOrderLineFulfilment({
            fulfillmentType,
            fulfilledQuantity,
            properties,
            propertiesPriceMinor,
            baseUnitPriceMinor,
        }, order.currencyDecimalPlaces);
        return {
        ...item,
        ...facts,
        bundle,
        // What the apps charged on this row ("Protection ৳350"), a bundle's once per bundle unit.
        addOns: presentBuyerLineAddOns(addOns, order.currencyDecimalPlaces),
        price: buyerLineUnitPrice({ ...item, unitsTotalMinor }, order.currencyDecimalPlaces),
        unitPrice: buyerLineUnitPrice({ ...item, unitsTotalMinor }, order.currencyDecimalPlaces),
        lineTotal: amount(unitsTotalMinor),
        unitsTotalMinor,
        productImage: historicalOrderImageUrl(productImageObjectKey, productImageStatus),
        createdAt: timestampToIso(item.createdAt),
        };
    });

    const formattedShipments = shipments.map(({ shipmentAmountMinor, itemsJson, ...shipment }) => ({
        ...shipment,
        statusLabel: customerShipmentStatusLabel(shipment.status),
        shipmentAmount: optionalAmount(shipmentAmountMinor),
        items: readParcelItems(itemsJson),
        lastChecked: timestampToIso(shipment.lastChecked),
        updatedAt: timestampToIso(shipment.updatedAt),
        createdAt: timestampToIso(shipment.createdAt),
    }));

    const formattedPayments = payments.map(({ amountMinor, ...payment }) => ({
        ...payment,
        amount: amount(amountMinor),
        createdAt: timestampToIso(payment.createdAt),
        updatedAt: timestampToIso(payment.updatedAt),
    }));

    const plan = plans[0];
    const paymentPlan = plan
        ? {
            totalAmount: amount(plan.totalAmountMinor),
            depositAmount: amount(plan.depositAmountMinor),
            // A deposit's rest is what the order owes now, whatever it was when the plan was made.
            balanceDue: amount(plan.status === PaymentPlanStatus.DEPOSIT_PAID ? order.balanceDueMinor : plan.balanceDueMinor),
            balanceDueDate: plan.balanceDueDate,
            status: plan.status,
            depositPaidAt: timestampToIso(plan.depositPaidAt),
            balancePaidAt: timestampToIso(plan.balancePaidAt),
            createdAt: timestampToIso(plan.createdAt),
            updatedAt: timestampToIso(plan.updatedAt),
        }
        : null;

    const codRow = codRows[0];
    const cod = codRow
        ? {
            codStatus: codRow.codStatus,
            deliveryAttempts: codRow.deliveryAttempts,
            failureReason: codRow.failureReason,
            collectedAmount: optionalAmount(codRow.collectedAmountMinor),
            receiptUrl: codRow.receiptUrl,
            lastAttemptAt: timestampToIso(codRow.lastAttemptAt),
            collectedAt: timestampToIso(codRow.collectedAt),
            updatedAt: timestampToIso(codRow.updatedAt),
        }
        : null;

    const activeRefundOperation = summarizeActiveRefundOperation(refundAttemptViews, "customer");
    const supportRequestActions = applyCustomerRequestPolicyToSupportActions(
        customerRequestPolicy,
        getCustomerOrderSupportRequestActions(order, {
            hasShipment: formattedShipments.length > 0,
            hasActiveRefundOperation: Boolean(activeRefundOperation),
            activeRequestTypes: getActiveSupportRequestTypes(supportRequests),
            // A return names the lines that reached the buyer (buyer QA m4).
            returnableItems: returnableOrderLines(items),
        }),
        { order },
    );

    const { progress, timeline } = buildCustomerOrderTracking({
        order,
        statusEvents,
        shipments: formattedShipments,
        payments: formattedPayments,
        refunds,
        requests: supportRequests,
    });

    return {
        order: {
            id: order.id,
            orderNumber: order.orderNumber,
            invoiceNumber: order.invoiceNumber,
            status: order.status,
            statusLabel: customerOrderStatusLabel(buyerOrderView(buyerOrderFacts(order), "account").status),
            ...orderMoneyAmounts(order),
            balanceDue: amount(getCustomerVisibleBalanceDueMinor(order)),
            returnedNotCharged: amount(order.returnedMinor),
            refundedAmount: amount(refundedOfTotalMinor(order)),
            currencyCode: order.currencyCode,
            currencyDecimalPlaces: order.currencyDecimalPlaces,
            subtotalAmountMinor: order.subtotalAmountMinor,
            shippingAmountMinor: order.shippingAmountMinor,
            shippingMethodId: order.shippingMethodId,
            shippingMethodName: order.shippingMethodName,
            shippingMethodDescription: order.shippingMethodDescription,
            shippingMethodBaseAmountMinor: order.shippingMethodBaseAmountMinor,
            shippingFeeWaived: order.shippingFeeWaived,
            discountAmountMinor: order.discountAmountMinor,
            taxAmountMinor: order.taxAmountMinor,
            totalAmountMinor: order.totalAmountMinor,
            taxLabel: order.taxLabel,
            pricesIncludeTax: order.pricesIncludeTax,
            paymentStatus: order.paymentStatus,
            paymentMethod: order.paymentMethod,
            paymentTerms: presentBuyerPaymentTerms(order),
            fulfillmentStatus: order.fulfillmentStatus,
            expectedDelivery: order.expectedDelivery,
            customerName: order.customerName,
            customerPhone: order.customerPhone,
            shippingAddress: order.shippingAddress,
            shippingAddressLine2: order.shippingAddressLine2,
            shippingCountryCode: order.shippingCountryCode,
            shippingDependentLocality: order.shippingDependentLocality,
            shippingLocality: order.shippingLocality,
            shippingAdminArea: order.shippingAdminArea,
            shippingPostalCode: order.shippingPostalCode,
            shippingCompany: order.shippingCompany,
            shippingName: order.shippingName,
            shippingPhone: order.shippingPhone,
            city: order.city,
            zone: order.zone,
            area: order.area,
            cityName: order.cityName,
            zoneName: order.zoneName,
            areaName: order.areaName,
            requiresShipping: order.requiresShipping,
            shippingMethodKind: presentShippingMethodKind(order.shippingMethodKind),
            pickup: presentOrderPickup(order),
            conversationId,
            notes: order.notes,
            createdAt: timestampToIso(order.createdAt),
            updatedAt: timestampToIso(order.updatedAt),
        },
        fulfillments,
        items: formattedItems,
        // The add-on summary rows from the real lines (never the folded rows' entries).
        addOns: buyerOrderAddOnTotals(items, order.subtotalAmountMinor ?? 0, language),
        shipments: formattedShipments,
        payments: formattedPayments,
        refundAttempts: refundAttemptViews,
        activeRefundOperation,
        supportRequests,
        supportRequestActions,
        // The store's own words; null leaves the default to the storefront's page language.
        supportRequestIntro: customerRequestPolicy.introText,
        paymentPlan,
        cod,
        progress,
        timeline,
    };
}
