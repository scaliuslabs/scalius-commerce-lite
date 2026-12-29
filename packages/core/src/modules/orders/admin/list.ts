// The dashboard order list: views, filters, search and export details.
import { listCountCap } from "@scalius/shared/pagination";
import { looksLikeDiscountCode, normalizeDiscountCode } from "@scalius/shared/discount-code";
import { chunkForD1, type Database, getDatabaseProviderForClient, safeBatch } from "@scalius/database/client";
import {
    orders,
    orderItems,
    currentLineEntries,
    orderSupportRequests,
    deliveryShipments,
    deliveryProviders,
    paymentSessionAttempts,
    orderPayments,
    orderRefunds,
    orderReturns,
    codTracking,
    CodStatus,
    promotionCodes,
    promotionRedemptions,
    OrderStatus,
    PaymentMethod,
    PaymentStatus,
    FulfillmentStatus,
    ShipmentStatus,
    webhookEvents,
} from "@scalius/database/schema";
import { and, asc, sql, desc, eq, inArray, isNull, notInArray, type SQL, type SQLWrapper } from "drizzle-orm";
import { BULK_MATCHING_SLICE, matchingSliceCondition, nextMatchingCursor } from "../../../utils/bulk-matching";
import { ARCHIVABLE_ORDER_STATUSES } from "../archive-policy";
import { overdueOrderCondition } from "../payment-terms-columns";
import { containsText } from "../../../utils/text-match";
import { inNamedSet, listTotal, planListRead, walkMatches, type ListSearch, type NamedSet } from "../../../utils/list-lead";
import { orderHasParcelToLookAt, parcelToLookAt, parcelToLookAtOrderIds } from "../../delivery";
import { inJsonArray } from "../../../utils/in-json-array";
import { qualifiedColumn } from "../../../utils/qualified-column";
import type { CursorValueKind } from "@scalius/shared/pagination";
import {
    COUNT_PROBE_COLUMN,
    cappedCountQuery,
    cappedPagination,
    planKeysetPage,
    resolveReferencedBoundary,
} from "../../../utils/keyset";
import { peopleSearch, searchKeyColumn } from "../../../search";
import { fromMinor } from "@scalius/shared/money";
import { unixToDate } from "@scalius/shared/utils";
import type { OrderChannel } from "@scalius/shared/order-channel";
import { ORDER_STATUSES } from "@scalius/shared/order-state";
import { isGenericAdminOrderStatusTransitionAllowed } from "@scalius/shared/order-admin-actions";
import type { OrderBillingAddressFields, OrderPaymentRecoveryFilter, OrderShipmentSummary } from "../types";
import { orderBillingAddressFields, orderBillingAddressSelection } from "../billing-address";
import { orderNumberSearchCondition } from "../number";
import { orderMoneyAmounts, orderMoneySelection } from "../money";
import { triedRefundSql } from "./refund-kept";
import { readMoneyToReturn } from "./money-to-return";
import { formatOrderCsvLineProperties } from "../csv-export";
import {
  disputedOrderIds,
  type RefundAttemptVisibilityRow,
  resolveActiveRefundOperationsForOrders,
  selectActiveRefundAttemptRowsForOrders,
  lateMoneyToReturnSql,
  setAsideHeldSql,
    lateRefundMarkedSql,
} from "../../payments";
import { activePaymentSessionAttemptExistsCondition, noActiveRefundAttemptForOrderColumnCondition, noActiveShipmentClaimCondition, orderChargesMinor, refundsNeedingStaffOrderIds, shipUnitsLeftCondition, owesMoneyBackSql, settledRestSql, orderRiskHistorySql, parseOrderRiskHistory } from "../../order-kernel";
import {
    onlinePaymentMethod,
    paymentRecoveryLifecycleCondition,
    unappliedPaymentEventCondition,
    orderListFactsSelection,
    type OrderListFactsRow,
    type OrderListPaymentAttemptRow,
    presentOrderListFacts,
    buildShipmentRecoverySummary,
    buildPaymentRecoverySummary,
} from "./shared";
import { orderActionFactsSelection, orderActionsFromFacts, waitsForStaffFirst, withoutActionFacts, type OrderActionFactsRow } from "../status/action-facts";

const MAX_ORDER_LIST_LIMIT = 100;

type OrderListSort = "relevance" | "customerName" | "totalAmount" | "status" | "createdAt" | "updatedAt";

/**
 * The sorts that walk by keyset: the sort column (read raw, exactly as the
 * ORDER BY compares it) and the type of its cursor value. `id` is the unique
 * tiebreaker. None of these columns is nullable. The customer's name is
 * personal data, so its cursors are references: they name the order and never
 * carry the name (a URL must not hold it); the name is read back by id.
 */
const ORDER_KEYSET_SORTS = {
    createdAt: { column: orders.createdAt, kind: "number" },
    updatedAt: { column: orders.updatedAt, kind: "number" },
    // The order's worth in the shop's currency, at the rate it was placed at: £100 comes before ৳200.
    totalAmount: { column: orders.totalShopMinor, kind: "number" },
    customerName: { column: orders.customerName, kind: "text", referenced: true },
    status: { column: orders.status, kind: "text" },
} as const satisfies Record<Exclude<OrderListSort, "relevance">, { column: SQLWrapper; kind: CursorValueKind; referenced?: boolean }>;
type OrderListItemCountRow = {
    orderId: string;
    count: number;
    totalQuantity: number;
};
type OrderListShipmentRow = {
    orderId: string;
    id: string;
    providerId: string | null;
    providerType: string | null;
    courierName: string | null;
    status: string;
    rawStatus: string | null;
    externalId: string | null;
    trackingId: string | null;
    lastChecked: Date | null;
    updatedAt: Date | null;
    createdAt: Date | null;
    providerName: string | null;
};

function staleOrFailedPaymentSessionAttemptExistsCondition(orderIdSql: SQL) {
    return sql`EXISTS (
        SELECT 1 FROM ${paymentSessionAttempts}
        WHERE ${paymentSessionAttempts.orderId} = ${orderIdSql}
          AND (
            ${paymentSessionAttempts.status} = 'failed'
            OR (
              ${paymentSessionAttempts.status} = 'processing'
              AND (
                ${paymentSessionAttempts.claimExpiresAt} IS NULL
                OR ${paymentSessionAttempts.claimExpiresAt} <= unixepoch()
              )
            )
          )
    )`;
}

function paymentRecoveryFilterCondition(filter: OrderPaymentRecoveryFilter) {
    const orderIdSql = sql`${orders.id}`;
    const activeAttempt = activePaymentSessionAttemptExistsCondition(orderIdSql);
    const staleOrFailedAttempt = staleOrFailedPaymentSessionAttemptExistsCondition(orderIdSql);
    const hostedMethod = onlinePaymentMethod(orders.paymentMethod);
    // As the row's own summary says it (buildPaymentRecoverySummary): money the store could not apply counts on any
    // order, one paid in cash or closed included.
    const needsAttention = sql`(
        ${orders.id} IN (SELECT ${webhookEvents.orderId} FROM ${webhookEvents} WHERE ${unappliedPaymentEventCondition()})
        OR (
          ${hostedMethod}
          AND ${paymentRecoveryLifecycleCondition()} > 0
          AND (
            ${orders.paymentStatus} = ${PaymentStatus.FAILED}
            OR ${staleOrFailedAttempt}
          )
        )
    )`;
    const awaitingPayment = sql`(
        ${hostedMethod}
        AND ${orders.status} = ${OrderStatus.INCOMPLETE}
        AND ${orders.paymentStatus} = ${PaymentStatus.UNPAID}
        AND NOT ${activeAttempt}
        AND NOT ${staleOrFailedAttempt}
    )`;

    switch (filter) {
        case "processing":
            return activeAttempt;
        case "needs_attention":
            return needsAttention;
        case "awaiting_payment":
            return awaitingPayment;
        case "recoverable":
            return sql`(${activeAttempt} OR ${needsAttention} OR ${awaitingPayment})`;
    }
}

export const ORDER_LIST_VIEWS = [
    "unfulfilled",
    "unpaid",
    "cod_to_collect",
    /**
     * Parcels to check: cash staff marked failed, or a parcel its courier reports
     * failed or on hold or has said nothing of for a week (`parcelToLookAt`).
     */
    "delivery_failed",
    "returned",
    "ready_for_pickup",
    /** Invoices (net terms) past their due date with money still due. */
    "overdue",
    /**
     * Money the store must return by hand: a payment that arrived after the
     * order closed and that its provider could not refund, or money a
     * cancelled order still holds, such as a dispute won after the cancel
     * (archived or not).
     */
    "money_to_return",
    /** Orders with a dispute (chargeback) on a payment, open or decided (archived or not). */
    "disputes",
    /**
     * Orders with a refund in flight that waits on staff: accepted by the
     * provider but not recorded on the order, or unanswered past its window
     * (`refundsNeedingStaffOrderIds`; archived or not).
     */
    "refunds_to_resolve",
] as const;
export type OrderListView = (typeof ORDER_LIST_VIEWS)[number];

/**
 * The rowids of the orders a set names (`orderIds` selects `order_id`).
 * The CROSS JOIN keeps SQLite's join order: the set first, then each order
 * by id (SQLite has no statistics to choose by).
 */
function namedOrderRowids(orderIds: SQL): SQL {
    return sql`SELECT named_order.rowid FROM (${orderIds}) AS named
        CROSS JOIN orders AS named_order ON named_order.id = named.order_id`;
}

/** The orders `orderIds` names, as a set of the list; `has` asks the same of one order. */
function namedOrders(db: Database, orderIds: SQL, has?: SQL): NamedSet {
    return getDatabaseProviderForClient(db) === "postgres"
        ? { key: sql`${orders.id}`, keys: sql`SELECT named.order_id FROM (${orderIds}) AS named`, has }
        : { key: sql`orders.rowid`, keys: namedOrderRowids(orderIds), has };
}

/** The orders a small set names, as a condition: an indexed lookup of the set, never a probe of every order. */
const ordersAmong = (db: Database, orderIds: SQL): SQL => inNamedSet(namedOrders(db, orderIds));

/**
 * The orders that redeemed a discount code (case and surrounding spaces
 * ignored): the claim checkout commits with the order, one immutable
 * `promotion_redemptions` row per code discount, kept to that code. Driven
 * from the code's own indexes (the discount holding it,
 * `promotion_codes_identity_unique`, then its claims,
 * `promotion_redemptions_promotion_idx`), never a walk of orders. The one
 * query the dashboard list and the app API's `orders.list?discountCode=`
 * share.
 */
export function redeemedCodeOrderIds(code: string): SQL {
    const normalized = normalizeDiscountCode(code);
    return sql`SELECT ${promotionRedemptions.orderId} AS order_id FROM ${promotionRedemptions}
        WHERE ${promotionRedemptions.promotionId} IN (SELECT ${promotionCodes.promotionId} FROM ${promotionCodes} WHERE ${promotionCodes.normalizedCode} = ${normalized})
          AND ${promotionRedemptions.promotionCode} = ${normalized}`;
}

/** Whether one order redeemed the code: `redeemedCodeOrderIds`, asked by order. */
function orderRedeemedCode(code: string): SQL {
    return sql`EXISTS (${redeemedCodeOrderIds(code)} AND ${promotionRedemptions.orderId} = ${qualifiedColumn(orders.id)})`;
}

/** `redeemedCodeOrderIds` as a condition on `orders.id`. */
export function redeemedCodeCondition(code: string): SQL {
    return sql`${orders.id} IN (${redeemedCodeOrderIds(code)})`;
}

// Cash on delivery still out (`cod_tracking_status_idx`): couriers' work in flight.
// (Overdue invoices read `orders_payment_due_idx`, migration 0163, payment-terms-columns.ts.)
function codTrackingOrderIds(statuses: readonly string[]): SQL {
    return sql`SELECT ${codTracking.orderId} AS order_id FROM ${codTracking}
        WHERE ${inArray(codTracking.codStatus, [...statuses])}`;
}

const OPEN_STATUSES = [OrderStatus.PENDING, OrderStatus.PROCESSING, OrderStatus.CONFIRMED];
const COD_TO_COLLECT_STATUSES = [CodStatus.PENDING, CodStatus.FAILED] as const;
const COD_FAILED_STATUSES = [CodStatus.FAILED] as const;

const codTrackingOrders = (db: Database, statuses: readonly string[]): NamedSet => namedOrders(db, codTrackingOrderIds(statuses),
    sql`EXISTS (${codTrackingOrderIds(statuses)} AND ${codTracking.orderId} = ${qualifiedColumn(orders.id)})`);

// Open customer requests (the active-key index).
const openRequestOrderIds = () => sql`SELECT ${orderSupportRequests.orderId} AS order_id FROM ${orderSupportRequests}
    WHERE ${orderSupportRequests.activeKey} IS NOT NULL`;

const openRequestOrders = (db: Database): NamedSet => namedOrders(db, openRequestOrderIds(),
    sql`EXISTS (${openRequestOrderIds()} AND ${orderSupportRequests.orderId} = ${qualifiedColumn(orders.id)})`);

/**
 * The store holds money on an order that should not keep it, and nothing is
 * already sending it back: no refund on the order is in flight (money the
 * provider has not answered yet is on its way: one that ends failed brings
 * the order back), and one of
 * - the order is cancelled and still holds money (paid, net of refunds, less
 *   what banks withdrew in disputes and kept), whatever way it came back, a
 *   dispute won after the cancel included;
 * - a refund staff decided on did not go back, the store holds money, and
 *   nobody decided anew since (`triedRefundSql`);
 * - a payment that came late has not gone back in full, or a hold the order
 *   could not take is still held (`lateMoneyToReturnSql`), whatever the order
 *   is and whether or not that money counts as paid on it;
 * - it holds more than it may keep, its delivery charge having come down since (`beyondTotalMinorSql`);
 * - it owes for returned goods (`returnOwedMinorSql`).
 * Once money went back by hand, less than a step of cash is settled (`settledRestSql`).
 */
function moneyToReturnCondition(db: Database): SQL {
    const orderId = qualifiedColumn(orders.id);
    return sql`${ordersAmong(db, moneyToReturnCandidateIds())}
        AND ${noActiveRefundAttemptForOrderColumnCondition()}
        AND ((${orders.status} = ${OrderStatus.CANCELLED} AND ${orders.paidAmountMinor} > ${orders.disputedMinor} + ${settledRestSql()})
            OR (${triedRefundSql(orderId)} > 0 AND ${orders.paidAmountMinor} - ${orders.disputedMinor} + ${setAsideHeldSql(orderId)} > 0)
            OR ${lateMoneyToReturnSql(orderId)}
            OR ${owesMoneyBackSql()} = 1)`;
}

/**
 * The orders Money to return may list, each part from its own partial index:
 * cancelled orders the store holds money on (`orders_money_to_return_idx`),
 * orders paid beyond their total (`orders_overpaid_idx`),
 * late payments and holds not gone back (`order_payments_late_refund_idx`, both
 * 0220), refunds that ended failed or partial (`order_refunds_unsettled_idx`, 0222),
 * refunds that left money owed (`order_refunds_owes_rest_idx`) and
 * returns that may owe money (`order_returns_owes_refund_idx`). The read is proportional to these,
 * never to the order history; the literals match the indexes' predicates. The refunds are one
 * nested part: D1 takes five parts in a compound select.
 */
function moneyToReturnCandidateIds(): SQL {
    return sql`SELECT ${orders.id} AS order_id FROM ${orders}
        WHERE ${orders.status} = 'cancelled' AND ${orders.paidAmountMinor} > ${orders.disputedMinor}
        UNION
        SELECT ${orders.id} AS order_id FROM ${orders}
        WHERE ${orders.paidAmountMinor} > ${orders.totalAmountMinor}
        UNION
        SELECT ${orderPayments.orderId} AS order_id FROM ${orderPayments}
        WHERE ${lateRefundMarkedSql(orderPayments.metadata)}
        UNION
        SELECT refunds.order_id FROM (
            SELECT ${orderRefunds.orderId} AS order_id FROM ${orderRefunds}
            WHERE ${orderRefunds.status} IN ('failed', 'partial')
            UNION
            SELECT ${orderRefunds.orderId} AS order_id FROM ${orderRefunds}
            WHERE ${orderRefunds.owesRest} = 1
        ) AS refunds
        UNION
        SELECT ${orderReturns.orderId} AS order_id FROM ${orderReturns}
        WHERE ${orderReturns.owesRefund} = 1`;
}

/**
 * The order tabs. Each view means money or work the merchant still has, so
 * cancelled, returned and unfinished online checkouts never sit in Unpaid or
 * Unfulfilled (ORD-09); cash on delivery gets its own views (ORD-29), each
 * also within the cash still out (`orderListViewSet`).
 */
function orderListViewCondition(db: Database, view: OrderListView): SQL {
    switch (view) {
        case "unfulfilled":
            return sql`${inArray(orders.status, OPEN_STATUSES)}
                AND ${orders.fulfillmentStatus} <> ${FulfillmentStatus.COMPLETE} AND ${orders.fulfillmentStatus} <> ${FulfillmentStatus.REFUNDED}`;
        case "unpaid":
            return sql`${inArray(orders.paymentStatus, [PaymentStatus.UNPAID, PaymentStatus.PARTIAL])}
                AND ${notInArray(orders.status, [
                    OrderStatus.CANCELLED,
                    OrderStatus.RETURNED,
                    OrderStatus.REFUNDED,
                    OrderStatus.INCOMPLETE,
                ])}`;
        case "cod_to_collect":
            return sql`${orders.paymentMethod} = ${PaymentMethod.COD}
                AND ${inArray(orders.status, [OrderStatus.SHIPPED, OrderStatus.DELIVERED])}
                AND ${orders.balanceDueMinor} > 0`;
        case "delivery_failed":
            // Parcels to check: cash staff marked failed, or a parcel its courier reports failed or on hold,
            // or has said nothing of for a week. Named from their own indexes, never a walk of orders.
            return sql`${ordersAmong(db, sql`${codTrackingOrderIds(COD_FAILED_STATUSES)} UNION ${parcelToLookAtOrderIds(db)}`)}
                AND (+${orders.status} = ${OrderStatus.SHIPPED} OR ${orderHasParcelToLookAt()})`;
        case "returned":
            return sql`${orders.status} = ${OrderStatus.RETURNED}`;
        case "overdue":
            return overdueOrderCondition();
        case "money_to_return":
            return moneyToReturnCondition(db);
        case "disputes":
            // The dispute table's order index, never a probe per order.
            return ordersAmong(db, disputedOrderIds());
        case "refunds_to_resolve":
            return ordersAmong(db, refundsNeedingStaffOrderIds());
        case "ready_for_pickup": {
            // Shopify's "Ready for pickup": marked ready, not collected yet.
            // Read from the pickup orders' own index (`orders_list_pickup_idx`):
            // SQLite's `+` keeps it off the status index, whose open orders
            // are mostly shipped ones (PostgreSQL's compiler drops the `+`).
            return sql`${orders.shippingMethodKind} = 'pickup'
                AND ${orders.pickupReadyAt} IS NOT NULL
                AND ${orders.fulfillmentStatus} <> ${FulfillmentStatus.COMPLETE} AND ${orders.fulfillmentStatus} <> ${FulfillmentStatus.REFUNDED}
                AND +${orders.status} IN (${sql.join(OPEN_STATUSES.map((value) => sql`${value}`), sql`, `)})`;
        }
    }
}

/**
 * The work a view follows, a few orders or thousands: cash couriers still hold, and the orders still open. A shop with
 * years of sent orders and thirty to send would else walk them all to fill the page.
 */
function orderListViewSet(db: Database, view: OrderListView | undefined): NamedSet | undefined {
    if (view === "unfulfilled" && getDatabaseProviderForClient(db) !== "postgres") return {
        key: sql`orders.rowid`,
        keys: sql`SELECT open_order.rowid FROM orders AS open_order INDEXED BY orders_status_idx
            WHERE open_order.status IN (${sql.join(OPEN_STATUSES.map((value) => sql`${value}`), sql`, `)})
                AND open_order.fulfillment_status <> ${FulfillmentStatus.COMPLETE} AND open_order.fulfillment_status <> ${FulfillmentStatus.REFUNDED}`,
        // The view's own condition already asks it of a row.
        has: sql`1 = 1`,
    };
    return view === "cod_to_collect" ? codTrackingOrders(db, COD_TO_COLLECT_STATUSES) : undefined;
}

/** How the order reaches the buyer: shipped, collected, or nothing physical. */
export const ORDER_DELIVERY_METHOD_FILTERS = ["delivery", "pickup", "none"] as const;
export type OrderDeliveryMethodFilter = (typeof ORDER_DELIVERY_METHOD_FILTERS)[number];

function orderDeliveryMethodCondition(filter: OrderDeliveryMethodFilter): SQL {
    switch (filter) {
        case "delivery":
            return sql`${orders.requiresShipping} = 1`;
        case "pickup":
            return sql`${orders.shippingMethodKind} = 'pickup'`;
        case "none":
            return sql`${orders.requiresShipping} = 0 AND ${orders.shippingMethodKind} IS NULL`;
    }
}

function normalizeListPositiveInteger(value: number | undefined, fallback: number, max?: number): number {
    if (!Number.isFinite(value)) return fallback;
    const integer = Math.trunc(value as number);
    const minBounded = Math.max(1, integer);
    return max == null ? minBounded : Math.min(minBounded, max);
}

/** What a search reads of an order to test it (`OrderSearch.matches`). */
const orderSearchText = {
    id: orders.id,
    customerName: orders.customerName,
    customerPhone: orders.customerPhone,
    customerEmail: orders.customerEmail,
};

interface OrderSearch extends ListSearch<{ id: string; customerName: string; customerPhone: string | null; customerEmail: string | null; identified: number }> {
    /** The sources that are not words, asked of one order: 1 or 0. */
    identified: SQL<number>;
}

/**
 * The orders a search finds: the order number, its buyer (`peopleSearch`: the
 * name in either script, the phone or its last digits, the e-mail), a
 * discount code, or the courier's consignment or tracking id. Every source
 * is an index lookup, so a search reads its matches only, never every order.
 */
function orderSearch(db: Database, term: string): OrderSearch {
    const key = sql.raw(searchKeyColumn(db));
    const orderNumberCondition = orderNumberSearchCondition(term);
    // "#1516" is an order and nothing else; "1516" may also end a phone.
    if (orderNumberCondition && term.startsWith("#")) {
        return {
            set: { key: sql`orders.${key}`, keys: sql`SELECT ${key} FROM ${orders} WHERE ${orderNumberCondition}` },
            identified: sql<number>`CASE WHEN ${orderNumberCondition} THEN 1 ELSE 0 END`,
            matches: (order) => Number(order.identified) === 1,
        };
    }
    const people = peopleSearch(db, "orders", term);
    // A discount code finds the orders that redeemed it, typed in any case.
    const code = looksLikeDiscountCode(term) ? term : undefined;
    // Merchants also look orders up by the courier's consignment or tracking id.
    const tracked = sql`(lower(${deliveryShipments.trackingId}) = lower(${term}) OR lower(${deliveryShipments.externalId}) = lower(${term}))`;
    const setWith = (peopleKeys: SQL | undefined): NamedSet => ({ key: sql`orders.${key}`, keys: sql.join([
        ...(orderNumberCondition ? [sql`SELECT ${key} FROM ${orders} WHERE ${orderNumberCondition}`] : []),
        ...(peopleKeys ? [peopleKeys] : []),
        // One source: D1 takes five terms in a compound SELECT, and the list's plan adds one.
        sql`SELECT ${key} FROM ${orders} WHERE ${orders.id} IN (${code ? sql`${redeemedCodeOrderIds(code)} UNION ALL ` : sql``}SELECT ${deliveryShipments.orderId} FROM ${deliveryShipments} WHERE ${tracked})`,
    ], sql` UNION ALL `) });
    const identities: SQL[] = [
        ...(orderNumberCondition ? [orderNumberCondition] : []),
        ...(code ? [orderRedeemedCode(code)] : []),
        // The unary `+` keeps SQLite on the two id indexes, which hold no such id for nearly every order.
        sql`EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE +${deliveryShipments.orderId} = ${qualifiedColumn(orders.id)} AND ${tracked})`,
    ];
    const identified = sql<number>`CASE WHEN ${sql.join(identities, sql` OR `)} THEN 1 ELSE 0 END`;
    const narrow = people?.narrow;
    return {
        set: setWith(people?.keys),
        parts: narrow && {
            rows: async (where) => await db.select({ ...orderSearchText, identified }).from(orders).where(where),
            narrow: async () => {
                const narrowed = await narrow();
                return "found" in narrowed ? { found: setWith(narrowed.found) } : { among: setWith(narrowed.rarest) };
            },
        },
        identified,
        matches: (order) => Number(order.identified) === 1
            || (people?.matches({ text: [order.customerName, order.customerPhone, order.customerEmail, order.id], phone: order.customerPhone, email: order.customerEmail }) ?? false),
    };
}

/** The order list's filters, shared by the list, its export and its "all matching" bulk actions. */
export interface OrderListFilter {
    search?: string;
    status?: string;
    view?: OrderListView;
    openRequest?: boolean;
    ids?: string[];
    paymentStatus?: string;
    paymentMethod?: string;
    fulfillmentStatus?: string;
    paymentRecovery?: OrderPaymentRecoveryFilter;
    deliveryMethod?: OrderDeliveryMethodFilter;
    channel?: OrderChannel;
    channelSource?: string;
    /** Orders that redeemed this discount code (`redeemedCodeOrderIds`). */
    discountCode?: string;
    /** Only orders at the stage this bulk action takes (`matchingActionCondition`). */
    readyFor?: MatchingOrderAction;
    showArchived?: boolean;
    startDate?: Date;
    endDate?: Date;
    appCondition?: SQL;
}

/** An order list's filter as SQL. */
interface OrderListConditions {
    /** Every condition but the live rows and the sets. */
    filters: SQL[];
    /** The sets of orders its filters name, but the search's. */
    sets: NamedSet[];
    search?: OrderSearch;
    /** For an order-number search, its relevance order. */
    rankExpression?: SQL;
    /** The filters name few orders already (a selection, money to act on), so they are read first. */
    named: boolean;
}

/**
 * The list's conditions and, for a search, its relevance order: one
 * definition for the rows the list shows and the rows an "all matching"
 * bulk action acts on.
 */
function orderListConditions(db: Database, filter: OrderListFilter): OrderListConditions {
    const {
        search,
        status,
        view,
        openRequest = false,
        ids,
        paymentStatus,
        paymentMethod,
        fulfillmentStatus,
        paymentRecovery,
        deliveryMethod,
        channel,
        channelSource,
        discountCode,
        showArchived = false,
        startDate,
        endDate,
    } = filter;
    const whereConditions: SQL[] = [];
    const sets: NamedSet[] = [];

    if (filter.appCondition) whereConditions.push(filter.appCondition);
    if (filter.readyFor) whereConditions.push(matchingActionCondition(filter.readyFor));
    if (ids) {
        // An explicit selection is exported as picked, archived or not.
        whereConditions.push(ids.length > 0 ? inJsonArray(orders.id, ids) : sql`1 = 0`);
    } else {
        // Money to return, disputes and refunds to resolve are shown archived or not: they are never hidden.
        if (view !== "money_to_return" && view !== "disputes" && view !== "refunds_to_resolve") {
            whereConditions.push(showArchived ? sql`${orders.archivedAt} IS NOT NULL` : sql`${orders.archivedAt} IS NULL`);
        }
    }

    let rankExpression: SQL | undefined = undefined;
    const trimmedSearch = search?.trim();
    const found = trimmedSearch ? orderSearch(db, trimmedSearch) : undefined;
    if (trimmedSearch && found) {
        const orderNumberCondition = orderNumberSearchCondition(trimmedSearch);
        // "#1001" puts that order first; the other matches read newest first.
        if (orderNumberCondition) rankExpression = sql`CASE WHEN ${orderNumberCondition} THEN 0 ELSE 1 END ASC`;
    }

    if (status) {
        whereConditions.push(sql`${orders.status} = ${status}`);
    }

    if (view) {
        whereConditions.push(orderListViewCondition(db, view));
        const cash = orderListViewSet(db, view);
        if (cash) sets.push(cash);
    }

    if (openRequest) {
        sets.push(openRequestOrders(db));
    }

    if (paymentStatus) {
        whereConditions.push(sql`${orders.paymentStatus} = ${paymentStatus}`);
    }

    if (paymentMethod) {
        whereConditions.push(sql`${orders.paymentMethod} = ${paymentMethod}`);
    }

    if (fulfillmentStatus) {
        whereConditions.push(sql`${orders.fulfillmentStatus} = ${fulfillmentStatus}`);
    }

    if (deliveryMethod) {
        whereConditions.push(orderDeliveryMethodCondition(deliveryMethod));
    }

    if (channel) {
        whereConditions.push(sql`${orders.channel} = ${channel}`);
    }

    if (channelSource) {
        whereConditions.push(sql`${orders.channelSource} = ${channelSource}`);
    }

    if (discountCode?.trim()) {
        sets.push(namedOrders(db, redeemedCodeOrderIds(discountCode), orderRedeemedCode(discountCode)));
    }

    if (paymentRecovery) {
        whereConditions.push(paymentRecoveryFilterCondition(paymentRecovery));
    }

    if (startDate) {
        const startTs = Math.floor(startDate.getTime() / 1000);
        whereConditions.push(sql`${orders.createdAt} >= ${startTs}`);
    }

    if (endDate) {
        const endTs = Math.floor(endDate.getTime() / 1000);
        whereConditions.push(sql`${orders.createdAt} <= ${endTs}`);
    }

    return {
        filters: whereConditions,
        sets,
        search: found,
        rankExpression,
        // Money to return, refunds to resolve and parcels to check name their own small sets (their indexes).
        named: ids !== undefined || view === "money_to_return" || view === "refunds_to_resolve" || view === "delivery_failed",
    };
}

/**
 * Orders not in the trash. Every list index starts with `deleted_at`: where the
 * filters name the orders, the unary `+` keeps SQLite off them, so it reads
 * those by rowid instead of walking an index past rows that cannot match.
 */
const liveOrders = (named: boolean): SQL => named ? sql`+${orders.deletedAt} IS NULL` : isNull(orders.deletedAt);

/** How an order list reads its rows (`utils/list-lead.ts`). */
function planOrderListRead(db: Database, list: OrderListConditions) {
    const conditions = (named: boolean) => [liveOrders(named || list.named), ...list.filters];
    return planListRead(db, { table: sql`orders`, conditions, sets: list.sets, search: list.search });
}

/** The orders of a tab whose condition stands alone, for a count that stops at the lists' cap (Home counts these four). */
export function orderViewWhere(db: Database, view: "unfulfilled" | "overdue" | "money_to_return" | "refunds_to_resolve" | "delivery_failed"): SQL {
    const list = orderListConditions(db, { view });
    return and(liveOrders(list.named), ...list.filters)!;
}

/** The rows of a list's order a walk tests against its search. */
const readForSearch = (db: Database, search: OrderSearch, where: SQL | undefined, orderBy: SQL[], window: { limit: number; offset: number }) => db
    .select({ ...orderSearchText, version: orders.version, orderNumber: orders.orderNumber, identified: search.identified })
    .from(orders).where(where).orderBy(...orderBy).limit(window.limit).offset(window.offset);

/** What staff do to every order a list's filter matches. */
export const MATCHING_ORDER_ACTIONS = ["archive", "confirm", "send", "ship"] as const;
export type MatchingOrderAction = (typeof MATCHING_ORDER_ACTIONS)[number];

/** The statuses the Confirmed move starts from. */
const CONFIRMABLE_STATUSES = ORDER_STATUSES.filter((status) => status !== "confirmed" && isGenericAdminOrderStatusTransitionAllowed(status, "confirmed"));

/**
 * The orders an "all matching" action reads: those at its stage. The action
 * itself still decides each one, so an order at the right stage that is held,
 * being refunded or being booked comes back refused with its reason.
 */
function matchingActionCondition(action: MatchingOrderAction): SQL {
    if (action === "archive") {
        // The archive write's own claim guard, so the prefilter offers only what it will archive.
        return and(inArray(orders.status, [...ARCHIVABLE_ORDER_STATUSES]), noActiveShipmentClaimCondition())!;
    }
    if (action === "confirm") return inArray(orders.status, CONFIRMABLE_STATUSES);
    return and(eq(orders.status, OrderStatus.CONFIRMED), shipUnitsLeftCondition(qualifiedColumn(orders.id)))!;
}

/**
 * One slice of a bulk action on all matching orders (`utils/bulk-matching.ts`):
 * the next `limit` orders the list's filter matches after `cursor`, in id
 * order, that are at the action's stage.
 */
export async function listMatchingOrders(
    db: Database,
    filter: OrderListFilter,
    action: MatchingOrderAction,
    cursor: string | undefined,
    limit: number = BULK_MATCHING_SLICE,
): Promise<{ orders: Array<{ id: string; version: number; orderNumber: number | null }>; next: string | null }> {
    const list = orderListConditions(db, { ...filter, readyFor: action, showArchived: false, ids: undefined });
    const read = await planOrderListRead(db, list);
    const slice = (where: SQL) => and(where, matchingSliceCondition(orders.id, cursor));
    const walked = read.walk && await walkMatches(limit, (window) => readForSearch(db, list.search!, slice(read.where), [asc(orders.id)], window), read.walk.matches);
    const rows = walked?.rows.slice(0, limit) ?? await db
        .select({ id: orders.id, version: orders.version, orderNumber: orders.orderNumber })
        .from(orders)
        .where(slice(read.walk?.where ?? read.where))
        .orderBy(asc(orders.id))
        .limit(limit);
    return {
        orders: rows.map(({ id, version, orderNumber }) => ({ id, version, orderNumber })),
        next: nextMatchingCursor(rows, limit),
    };
}

/**
 * Returns a paginated, searchable list of orders for the admin dashboard.
 * Includes item counts and the latest shipment per order.
 */
export async function listOrders(db: Database, options: {
    search?: string;
    status?: string;
    paymentStatus?: string;
    paymentMethod?: string;
    fulfillmentStatus?: string;
    paymentRecovery?: OrderPaymentRecoveryFilter;
    view?: OrderListView;
    deliveryMethod?: OrderDeliveryMethodFilter;
    /** Where the order came from (`orders_list_channel_idx`). */
    channel?: OrderChannel;
    /** A stored source slug (`facebook`, `walk_in`, …). */
    channelSource?: string;
    /** Orders that redeemed this discount code. */
    discountCode?: string;
    readyFor?: MatchingOrderAction;
    openRequest?: boolean;
    /** Exactly these orders (an export of a page or a selection). */
    ids?: string[];
    /** A numbered page; only the first `maxOffset` rows (plan limit) are reachable this way. */
    page?: number;
    limit?: number;
    /** Rows after this cursor (`pageInfo.endCursor` of the previous page). Excludes `before` and `page`. */
    after?: string;
    /** Rows before this cursor (`pageInfo.startCursor` of the next page). */
    before?: string;
    showArchived?: boolean;
    sort?: OrderListSort;
    order?: "asc" | "desc";
    startDate?: Date;
    endDate?: Date;
    /** An app column filter (plugins/list-columns.ts): an indexed match on the app's records. */
    appCondition?: SQL;
    /** False for the pages of an export: the matches are not counted, and `pagination` says nothing. */
    counts?: boolean;
}) {
    const {
        counts = true,
        search,
        status,
        view,
        openRequest = false,
        ids,
        paymentStatus,
        paymentMethod,
        fulfillmentStatus,
        paymentRecovery,
        deliveryMethod,
        channel,
        channelSource,
        discountCode,
        page: rawPage = 1,
        limit: rawLimit = 10,
        after,
        before,
        showArchived = false,
        sort = "createdAt",
        order = "desc",
        startDate,
        endDate,
    } = options;
    const page = normalizeListPositiveInteger(rawPage, 1);
    const limit = normalizeListPositiveInteger(rawLimit, 10, MAX_ORDER_LIST_LIMIT);

    const list = orderListConditions(db, {
        search,
        status,
        view,
        openRequest,
        ids,
        paymentStatus,
        paymentMethod,
        fulfillmentStatus,
        paymentRecovery,
        deliveryMethod,
        channel,
        channelSource,
        discountCode,
        showArchived,
        startDate,
        endDate,
        appCondition: options.appCondition,
        readyFor: options.readyFor,
    });
    const { rankExpression } = list;
    const read = await planOrderListRead(db, list);

    // Relevance is the order number first, then newest first. An order-number
    // search ranks per row and cannot seek, so it pages by position inside
    // the first `maxOffset` matches (it matches few). Every other sort walks
    // by keyset (sort value + id), relevance without a number as newest first.
    const relevanceRanked = sort === "relevance" && rankExpression !== undefined;
    const keysetSort = sort === "relevance" ? "createdAt" : sort;
    const direction = sort === "relevance" ? "desc" : order;
    const keysetSpec = ORDER_KEYSET_SORTS[keysetSort as keyof typeof ORDER_KEYSET_SORTS] ?? ORDER_KEYSET_SORTS.updatedAt;
    const referenced = !relevanceRanked && "referenced" in keysetSpec && keysetSpec.referenced === true;
    const boundary = referenced
        ? await resolveReferencedBoundary({ after, before }, { sort: keysetSort, direction }, async (id) => {
            const [row] = await db.select({ value: sql<string>`${keysetSpec.column}` }).from(orders).where(eq(orders.id, id)).limit(1);
            return row?.value;
        })
        : undefined;
    const plan = planKeysetPage({ page, limit, after, before, boundary }, {
        sort: relevanceRanked ? "relevance" : keysetSort,
        order: { column: keysetSpec.column, id: orders.id, direction },
        kind: keysetSpec.kind,
        referenced,
        ranked: relevanceRanked
            ? [
                rankExpression!,
                // Equally good matches read newest first.
                sql`${orders.createdAt} desc`,
                sql`${orders.id} desc`,
            ]
            : undefined,
    });

    // A search too common to read whole: the page's orders are found walking the sort order.
    const walked = read.walk && !relevanceRanked
        ? await walkMatches(plan.offset + plan.fetchLimit, (window) => readForSearch(db, list.search!, plan.pageWhere(read.where), plan.orderBy, window), read.walk.matches)
        : null;
    const whereClause = walked ? read.where : read.walk?.where ?? read.where;

    // The page's ids first, read from the sort index alone; the wide row and
    // its per-order facts are then read for those ids only. Sorting full rows
    // would compute every fact of every row tied on the sort value, and a
    // status or payment tab can tie thousands (a million-order store).
    const pageKeys = db
        .select({ id: orders.id })
        .from(orders)
        .where(plan.pageWhere(whereClause))
        .orderBy(...plan.orderBy)
        .limit(plan.fetchLimit)
        .offset(plan.offset);

    // What the list reads for itself; the action facts join it in the same statement, and the
    // response keeps of them only what this selection names.
    const ownColumns = {
        id: orders.id,
        customerName: orders.customerName,
        customerPhone: orders.customerPhone,
        customerEmail: orders.customerEmail,
        customerId: orders.customerId,
        ...orderMoneySelection(orders),
        currencyCode: orders.currencyCode,
        subtotalAmountMinor: orders.subtotalAmountMinor,
        taxAmountMinor: orders.taxAmountMinor,
        taxLabel: orders.taxLabel,
        pricesIncludeTax: orders.pricesIncludeTax,
        status: orders.status,
        paymentStatus: orders.paymentStatus,
        paymentMethod: orders.paymentMethod,
        fulfillmentStatus: orders.fulfillmentStatus,
        createdAt: sql<number>`CAST(${orders.createdAt} AS INTEGER)`,
        updatedAt: sql<number>`CAST(${orders.updatedAt} AS INTEGER)`,
        version: orders.version,
        shippingCountryCode: orders.shippingCountryCode,
        shippingLocality: orders.shippingLocality,
        city: orders.city,
        zone: orders.zone,
        area: orders.area,
        cityName: orders.cityName,
        zoneName: orders.zoneName,
        areaName: orders.areaName,
        shipmentClaimId: orders.shipmentClaimId,
        shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
        paymentRecoveryApplicable: paymentRecoveryLifecycleCondition(),
        // The sort column as stored (not the CAST above): a cursor must
        // compare exactly what the ORDER BY compared.
        keysetValue: sql<number | string>`${keysetSpec.column}`.as("keyset_value"),
        ...orderListFactsSelection(),
        buyerHistoryData: orderRiskHistorySql().as("buyer_history"),
    };
    const dataQuery = db
        .select({
            ...orderActionFactsSelection(),
            ...ownColumns,
        })
        .from(orders)
        .leftJoin(codTracking, eq(codTracking.orderId, orders.id))
        .where(walked
            ? inJsonArray(orders.id, walked.rows.slice(plan.offset, plan.offset + plan.fetchLimit).map(({ id }) => id))
            : inArray(orders.id, pageKeys))
        .orderBy(...plan.orderBy);

    // The total stops at `listCountCap`. A cursor page also counts the rows up
    // to its cursor so the dashboard can print "51-100 of 1,000+" instead of
    // only a total. Filters that name sets have their total already; past a
    // large one, neither is counted. The list indexes hold the live orders by
    // one of these fields, then by date (list-scale.d1.test.ts).
    const fields = [status, paymentStatus, paymentMethod, fulfillmentStatus, channel].filter(Boolean).length;
    const indexAlone = fields <= 1 && !(ids || search?.trim() || view || openRequest || paymentRecovery || deliveryMethod || channelSource || discountCode?.trim() || showArchived || options.appCondition);
    const totalCap = listCountCap(indexAlone);
    const positionCap = listCountCap(indexAlone && (keysetSort === "createdAt" || (fields === 0 && !startDate && !endDate)));
    const countProbe = (where: SQL | undefined, cap: number) =>
        cappedCountQuery(db, db.select(COUNT_PROBE_COLUMN).from(orders).where(where).$dynamic(), cap);
    const positionWhere = counts && (!read.lead || read.lead.first) ? plan.positionWhere(whereClause) : null;
    const statements: unknown[] = [
        dataQuery,
        ...(counts && !read.lead ? [countProbe(whereClause, totalCap)] : []),
        ...(positionWhere ? [countProbe(positionWhere, positionCap)] : []),
    ];

    // Batch counts + data in a single round-trip
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Drizzle D1 batch typing limitation
    const batchResult = await db.batch(statements as any) as any;
    const counted = (batchResult.slice(1) as { count: number }[][]).map(([row]) => Number(row?.count ?? 0));
    const fetched = batchResult[0] as ({
        id: string; customerName: string; customerPhone: string | null; customerEmail: string | null;
        customerId: string | null;
        currencyDecimalPlaces: number; totalAmountMinor: number; shippingAmountMinor: number;
        discountAmountMinor: number; paidAmountMinor: number; balanceDueMinor: number;
        subtotalAmountMinor: number;
        status: string; paymentStatus: string; paymentMethod: string | null; fulfillmentStatus: string;
        createdAt: number; updatedAt: number; version: number;
        shippingCountryCode: string | null; shippingLocality: string | null;
        city: string | null; zone: string | null; area: string | null;
        cityName: string | null; zoneName: string | null; areaName: string | null;
        shipmentClaimId: string | null; shipmentClaimExpiresAt: Date | number | string | null;
        paymentRecoveryApplicable: number;
        keysetValue: number | string;
        buyerHistoryData: string;
    } & OrderListFactsRow & OrderActionFactsRow)[];
    const { rows: results, pageInfo, pageStart } = plan.finish(fetched, positionWhere ? counted.at(-1) : Number.POSITIVE_INFINITY, positionCap);
    const total = listTotal(read.lead, { counted: counts ? counted[0] : undefined, walked, page: { start: pageStart, rows: results.length, more: pageInfo.hasNextPage } });

    const orderIds = results.map((r) => r.id);

    const enrichmentResults = await safeBatch(db, [
        results.length > 0
            ? db
                .select({
                    orderId: orderItems.orderId,
                    count: sql<number>`COUNT(*)`,
                    totalQuantity: sql<number>`SUM(${orderItems.quantity})`,
                })
                .from(orderItems)
                .where(inJsonArray(orderItems.orderId, orderIds))
                .groupBy(orderItems.orderId)
            : db.select({
                orderId: sql<string>`NULL`.as("orderId"),
                count: sql<number>`0`.as("count"),
                totalQuantity: sql<number>`0`.as("totalQuantity"),
            }).from(orderItems).where(sql`1=0`),
        results.length > 0
            ? db
                .select({
                    orderId: deliveryShipments.orderId,
                    id: deliveryShipments.id,
                    providerId: deliveryShipments.providerId,
                    providerType: deliveryShipments.providerType,
                    courierName: deliveryShipments.courierName,
                    status: deliveryShipments.status,
                    rawStatus: deliveryShipments.rawStatus,
                    externalId: deliveryShipments.externalId,
                    trackingId: deliveryShipments.trackingId,
                    lastChecked: deliveryShipments.lastChecked,
                    updatedAt: deliveryShipments.updatedAt,
                    createdAt: deliveryShipments.createdAt,
                    providerName: deliveryProviders.name,
                })
                .from(deliveryShipments)
                .leftJoin(
                    deliveryProviders,
                    eq(deliveryShipments.providerId, deliveryProviders.id),
                )
                .where(inJsonArray(deliveryShipments.orderId, orderIds))
                // In Parcels to check, the row speaks of the parcel that put its order there.
                .orderBy(waitsForStaffFirst, ...(view === "delivery_failed" ? [sql`CASE WHEN ${parcelToLookAt()} THEN 0 ELSE 1 END`] : []),
                    desc(deliveryShipments.createdAt), desc(deliveryShipments.id))
            : db.select({
                orderId: sql<string>`NULL`.as("orderId"),
                id: sql<string>`NULL`.as("id"),
                providerId: sql<string | null>`NULL`.as("providerId"),
                providerType: sql<string | null>`NULL`.as("providerType"),
                courierName: sql<string | null>`NULL`.as("courierName"),
                status: sql<string>`NULL`.as("status"),
                rawStatus: sql<string | null>`NULL`.as("rawStatus"),
                externalId: sql<string | null>`NULL`.as("externalId"),
                trackingId: sql<string | null>`NULL`.as("trackingId"),
                lastChecked: sql<Date | null>`NULL`.as("lastChecked"),
                updatedAt: sql<Date | null>`NULL`.as("updatedAt"),
                createdAt: sql<Date | null>`NULL`.as("createdAt"),
                providerName: sql<string | null>`NULL`.as("providerName"),
            }).from(deliveryShipments).where(sql`1=0`),
        results.length > 0
            ? db
                .select({
                    orderId: paymentSessionAttempts.orderId,
                    gateway: paymentSessionAttempts.gateway,
                    paymentType: paymentSessionAttempts.paymentType,
                    status: paymentSessionAttempts.status,
                    attempts: paymentSessionAttempts.attempts,
                    claimExpiresAt: paymentSessionAttempts.claimExpiresAt,
                    createdAt: paymentSessionAttempts.createdAt,
                    updatedAt: paymentSessionAttempts.updatedAt,
                })
                .from(paymentSessionAttempts)
                .where(inJsonArray(paymentSessionAttempts.orderId, orderIds))
                .orderBy(desc(paymentSessionAttempts.updatedAt), desc(paymentSessionAttempts.createdAt))
            : db.select({
                orderId: sql<string>`NULL`.as("orderId"),
                gateway: sql<string>`NULL`.as("gateway"),
                paymentType: sql<string>`NULL`.as("paymentType"),
                status: sql<string>`NULL`.as("status"),
                attempts: sql<number>`0`.as("attempts"),
                claimExpiresAt: sql<number | null>`NULL`.as("claimExpiresAt"),
                createdAt: sql<number>`0`.as("createdAt"),
                updatedAt: sql<number>`0`.as("updatedAt"),
            }).from(paymentSessionAttempts).where(sql`1=0`),
        selectActiveRefundAttemptRowsForOrders(db, orderIds),
    ]);
    const itemCounts = enrichmentResults[0] as OrderListItemCountRow[];
    const shipments = enrichmentResults[1] as OrderListShipmentRow[];
    const paymentAttempts = enrichmentResults[2] as OrderListPaymentAttemptRow[];
    const activeRefundAttemptRows = enrichmentResults[3] as RefundAttemptVisibilityRow[];
    const activeRefundOperations = resolveActiveRefundOperationsForOrders(
        activeRefundAttemptRows,
    );

    const itemCountMap = new Map(
        itemCounts.map((ic) => [
            ic.orderId,
            { count: ic.count, quantity: ic.totalQuantity },
        ]),
    );

    const shipmentMap = new Map<string, OrderShipmentSummary>();

    for (const shipment of shipments) {
        if (!shipmentMap.has(shipment.orderId)) {
            shipmentMap.set(shipment.orderId, {
                id: shipment.id,
                providerId: shipment.providerId,
                providerType: shipment.providerType,
                providerName: shipment.providerName,
                ...(shipment.courierName ? { courierName: shipment.courierName } : {}),
                status: shipment.status,
                rawStatus: shipment.rawStatus,
                externalId: shipment.externalId,
                trackingId: shipment.trackingId,
                lastChecked: unixToDate(shipment.lastChecked),
                updatedAt: unixToDate(shipment.updatedAt) ?? new Date(),
                createdAt: unixToDate(shipment.createdAt) ?? new Date(),
            });
        }
    }

    const attemptsByOrderId = new Map<string, OrderListPaymentAttemptRow[]>();
    for (const attempt of paymentAttempts) {
        if (!attempt.orderId) continue;
        const attempts = attemptsByOrderId.get(attempt.orderId) ?? [];
        attempts.push(attempt);
        attemptsByOrderId.set(attempt.orderId, attempts);
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    const toReturn = view === "money_to_return" ? await readMoneyToReturn(db, orderIds) : null;

    const formattedResults = results.map((order) => {
        const latestShipment = shipmentMap.get(order.id) || null;
        const {
            paymentRecoveryApplicable: _paymentRecoveryApplicable,
            keysetValue: _keysetValue,
            codStatus: _codStatus,
            codDeliveryAttempts: _codDeliveryAttempts,
            returnOwedMinor: _returnOwedMinor,
            refundedMinor: _refundedMinor,
            buyerHistoryData,
            ...publicOrder
        } = withoutActionFacts(order, ownColumns);
        const shipmentRecovery = buildShipmentRecoverySummary(order, latestShipment, nowSeconds);
        const unpaidReturns = parseOrderRiskHistory(buyerHistoryData).returnedToSender;
        const paymentRecovery = buildPaymentRecoverySummary(order, attemptsByOrderId.get(order.id) ?? [], nowSeconds);
        const activeRefundOperation = activeRefundOperations.get(order.id) ?? null;
        const items = itemCountMap.get(order.id);
        return {
            ...publicOrder,
            ...orderMoneyAmounts(order),
            ...presentOrderListFacts(order),
            // The buyer's cash parcels that came back unpaid, this order's own aside: said only where there are some.
            ...(unpaidReturns > 0 ? { buyerUnpaidReturns: unpaidReturns } : {}),
            ...(toReturn ? { moneyToReturn: fromMinor(toReturn.get(order.id)?.minor ?? 0, order.currencyDecimalPlaces) } : {}),
            createdAt: new Date(order.createdAt * 1000),
            updatedAt: new Date(order.updatedAt * 1000),
            itemCount: items?.count || 0,
            totalQuantity: items?.quantity || 0,
            latestShipment,
            shipmentRecovery,
            paymentRecovery,
            activeRefundOperation,
            actions: orderActionsFromFacts(order, nowSeconds),
        };
    });

    return {
        orders: formattedResults,
        pagination: cappedPagination(total.counted, pageStart, limit, { ...total, cap: totalCap }),
        pageInfo,
    };
}

/** Address, note and line items for an export page (at most 90 orders per read). */
export async function loadOrderExportDetails(db: Database, orderIds: readonly string[]) {
    const details = new Map<string, {
        shippingAddress: string | null;
        shippingAddressLine2: string | null;
        shippingDependentLocality: string | null;
        shippingAdminArea: string | null;
        shippingPostalCode: string | null;
        /** The billing snapshot (0119). */
        billing: OrderBillingAddressFields;
        notes: string | null;
        /** What apps charged beside goods and delivery. */
        chargesAmount: number;
        /** Every parcel's courier and tracking, in the order they left. */
        courierName: string | null;
        trackingId: string | null;
        lines: Array<{
            productName: string | null;
            variantLabel: string | null;
            quantity: number;
            unitPrice: number;
            lineTotal: number;
            /** Buyer inputs as "Engraving: Anika (+৳200)". */
            properties: string[];
        }>;
    }>();
    for (const chunk of chunkForD1(orderIds)) {
        const [orderRows, itemRows, shipmentRows] = await Promise.all([
            db.select({
                id: orders.id,
                shippingAddress: orders.shippingAddress,
                shippingAddressLine2: orders.shippingAddressLine2,
                shippingDependentLocality: orders.shippingDependentLocality,
                shippingAdminArea: orders.shippingAdminArea,
                shippingPostalCode: orders.shippingPostalCode,
                ...orderMoneySelection(orders), subtotalAmountMinor: orders.subtotalAmountMinor, taxAmountMinor: orders.taxAmountMinor, pricesIncludeTax: orders.pricesIncludeTax,
                ...orderBillingAddressSelection(orders),
                notes: orders.notes,
                currencyCode: orders.currencyCode,
                currencyDecimalPlaces: orders.currencyDecimalPlaces,
            }).from(orders).where(inArray(orders.id, chunk)).all(),
            db.select({
                orderId: orderItems.orderId,
                productName: orderItems.productName,
                variantLabel: orderItems.variantLabel,
                quantity: orderItems.quantity,
                unitPriceMinor: orderItems.unitPriceMinor,
                lineSubtotalMinor: orderItems.lineSubtotalMinor,
                properties: currentLineEntries,
            }).from(orderItems).where(inArray(orderItems.orderId, chunk)).orderBy(orderItems.createdAt, orderItems.id).all(),
            db.select({
                orderId: deliveryShipments.orderId,
                courierName: deliveryShipments.courierName,
                providerName: deliveryProviders.name,
                providerType: deliveryShipments.providerType,
                trackingId: deliveryShipments.trackingId,
                status: deliveryShipments.status,
            }).from(deliveryShipments)
                .leftJoin(deliveryProviders, eq(deliveryProviders.id, deliveryShipments.providerId))
                .where(inArray(deliveryShipments.orderId, chunk))
                .orderBy(deliveryShipments.createdAt, deliveryShipments.id)
                .all(),
        ]);
        const currencies = new Map(orderRows.map((row) => [row.id, row]));
        const parcels = new Map<string, { couriers: Set<string>; tracking: Set<string> }>();
        for (const shipment of shipmentRows) {
            if (shipment.status === ShipmentStatus.CANCELLED || shipment.status === ShipmentStatus.FAILED) continue;
            const entry = parcels.get(shipment.orderId) ?? { couriers: new Set<string>(), tracking: new Set<string>() };
            const courier = shipment.courierName?.trim() || shipment.providerName?.trim()
                || (shipment.providerType === "manual" ? "Own courier" : "");
            if (courier) entry.couriers.add(courier);
            if (shipment.trackingId?.trim()) entry.tracking.add(shipment.trackingId.trim());
            parcels.set(shipment.orderId, entry);
        }
        for (const row of orderRows) {
            const parcel = parcels.get(row.id);
            details.set(row.id, {
                shippingAddress: row.shippingAddress,
                shippingAddressLine2: row.shippingAddressLine2,
                shippingDependentLocality: row.shippingDependentLocality,
                shippingAdminArea: row.shippingAdminArea,
                shippingPostalCode: row.shippingPostalCode,
                billing: orderBillingAddressFields(row),
                notes: row.notes,
                chargesAmount: fromMinor(orderChargesMinor(row), row.currencyDecimalPlaces),
                courierName: parcel?.couriers.size ? [...parcel.couriers].join("; ") : null,
                trackingId: parcel?.tracking.size ? [...parcel.tracking].join("; ") : null,
                lines: [],
            });
        }
        for (const item of itemRows) {
            const currency = currencies.get(item.orderId);
            if (!currency) continue;
            const decimals = currency.currencyDecimalPlaces;
            details.get(item.orderId)?.lines.push({
                productName: item.productName,
                variantLabel: item.variantLabel,
                quantity: item.quantity,
                unitPrice: fromMinor(item.unitPriceMinor, decimals),
                lineTotal: fromMinor(item.lineSubtotalMinor, decimals),
                properties: formatOrderCsvLineProperties(item.properties, currency.currencyCode, decimals),
            });
        }
    }
    return details;
}

