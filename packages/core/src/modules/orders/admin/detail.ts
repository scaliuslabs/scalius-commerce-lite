import { readDeliveryPromise } from "@scalius/shared/delivery-promise";
import { readCheckoutAttributes } from "@scalius/shared/plugins/buyer-ui";
import { isAdVisit, parseStoredOrderVisit } from "@scalius/shared/order-visit";
// The dashboard order detail read.
import { orderShippingAddressSelection } from "../shipping-address";
import { orderBillingAddressSelection } from "../billing-address";
import { presentBuyerPaymentTerms } from "../payment-terms-columns";
import type { Database } from "@scalius/database/client";
import {
    orders,
    orderItems,
    currentLineEntries,
    customers,
    media,
    deliveryShipments,
    deliveryProviders,
    codTracking,
    inventoryLocations,
    orderEvents,
    orderSupportRequests,
    orderTagLinks,
    orderVisits,
    paymentPlans,
} from "@scalius/database/schema";
import { listOrderDiscountLines } from "../../promotions";
import { beyondTotalMinorSql, orderLineBuyerName, orderLineOrder, readOrderCharges, loweredMinorSql, loweredUnitsSql, type OrderAppFactRow, refundedUnitsSql, resolveOrderAppFacts, returnedNotChargedMinorSql, returnOwedUnitsSql, orderRiskHistorySql, parseOrderRiskHistory, selectOrderAppFactRows, STOCK_HELD_REASONS, type StockHeldReason, unitsLeftSql } from "../../order-kernel";
import { qualifiedColumn } from "../../../utils/qualified-column";
import { listOrderHolds } from "../holds";
import { sql, desc, eq, type SQL } from "drizzle-orm";
import { customerKind } from "../../customers";
import { fromMinor } from "@scalius/shared/money";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { refundLineValueMinor } from "@scalius/shared/refund-line-value";
import { unixToDate } from "@scalius/shared/utils";
import type { OrderDetails, OrderShipmentSummary } from "../types";
import { orderMoneyAmounts, orderMoneySelection } from "../money";
import { moneyDecidedSelection, moneyToReturnOf } from "./money-to-return";
import { returnedDeliveryShareMinor } from "./return-delivery-share";
import {
  listOrderPaymentSessionAttempts,
  listOrderRefundAttempts,
  summarizeActiveRefundOperation,
} from "../../payments";
import { listOrderSupportRequests } from "../order-support-requests";
import { storedObjectKeyUrl } from "../../../integrations/storage";
import { publishedMediaObjectKey } from "../../media-references";
import { retryTransientD1 } from "../../../utils/transient-d1";
import {
    paymentRecoveryLifecycleCondition,
    orderEditEvidenceSelection,
    orderListFactsSelection,
    presentOrderListFacts,
    buildShipmentRecoverySummary,
    buildPaymentRecoverySummary,
    heldCourierReport,
} from "./shared";
import { buildOrderEditReadiness } from "./readiness";
import { presentOrderLineFulfilment, presentOrderPickup } from "../line-presentation";
import { findOrderConversationForStaff, listAdminOrderFulfilments } from "../fulfilment-reads";
import { orderActionFactsSelection, orderActionsFromFacts, waitsForStaffFirst } from "../status/action-facts";

const ORDER_EDIT_EVIDENCE_KEYS = [
    "shipmentClaimId",
    "itemsLock",
    "parcelOut",
    "hasHandedOverItem",
    "hasPaymentPlan",
] as const;
type OrderEditEvidenceKey = (typeof ORDER_EDIT_EVIDENCE_KEYS)[number];

/** What the link that brought the buyer said (`order_visits`). */
function presentOrderVisit(stored: string | null): OrderDetails["visit"] {
    const visit = parseStoredOrderVisit(stored);
    return visit && {
        source: visit.source ?? null,
        medium: visit.medium ?? null,
        campaign: visit.campaign ?? null,
        referrer: visit.referrer ?? null,
        ad: isAdVisit(visit),
    };
}

function omitOrderEditEvidence<T extends Record<OrderEditEvidenceKey, unknown>>(
    order: T,
): Omit<T, OrderEditEvidenceKey> {
    const publicOrder: Record<string, unknown> = { ...order };
    for (const key of ORDER_EDIT_EVIDENCE_KEYS) delete publicOrder[key];
    return publicOrder as Omit<T, OrderEditEvidenceKey>;
}

/**
 * Returns full order details including all items and variant info.
 * Returns null if the order does not exist.
 */
export async function getOrderDetails(
    db: Database,
    id: string,
    relatedObjectsProjection?: SQL<string | null>,
): Promise<(OrderDetails & { relatedObjectsJson: string | null }) | null> {
    return retryTransientD1(() => getOrderDetailsOnce(db, id, relatedObjectsProjection));
}

async function getOrderDetailsOnce(
    db: Database,
    id: string,
    relatedObjectsProjection?: SQL<string | null>,
): Promise<(OrderDetails & { relatedObjectsJson: string | null }) | null> {
    // Every read is keyed by the order id, so they all go out in one wave
    // rather than waiting for the order row first.
    const orderRead = db
        .select({
            relatedObjectsJson: relatedObjectsProjection ?? sql<string | null>`null`,
            id: orders.id,
            customerName: orders.customerName,
            customerPhone: orders.customerPhone,
            customerEmail: orders.customerEmail,
            customerWhatsapp: orders.customerWhatsapp,
            customerId: orders.customerId,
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
            status: orders.status,
            notes: orders.notes,
            attributes: orders.attributes,
            ...orderShippingAddressSelection(orders),
            ...orderBillingAddressSelection(orders),
            pickupAddress: orders.pickupAddress,
            pickupHours: orders.pickupHours,
            paymentTermsDays: orders.paymentTermsDays,
            paymentDueAt: orders.paymentDueAt,
            version: orders.version,
            createdAt: sql<number>`CAST(${orders.createdAt} AS INTEGER)`,
            updatedAt: sql<number>`CAST(${orders.updatedAt} AS INTEGER)`,
            deletedAt: sql<number>`CAST(${orders.deletedAt} AS INTEGER)`,
            shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
            fulfillmentLocationId: orders.fulfillmentLocationId,
            paymentRecoveryApplicable: paymentRecoveryLifecycleCondition(),
            paymentMethod: orders.paymentMethod,
            hasPaymentPlan: sql<number>`EXISTS (SELECT 1 FROM ${paymentPlans} WHERE ${paymentPlans.orderId} = ${qualifiedColumn(orders.id)})`,
            ...orderEditEvidenceSelection(),
            ...orderListFactsSelection(),
            // What the buyer's link said, inside this statement (most orders have none).
            visitJson: sql<string | null>`(SELECT ${orderVisits.visit} FROM ${orderVisits} WHERE ${orderVisits.orderId} = ${sql`${orders.id}`})`,
        })
        .from(orders)
        .leftJoin(codTracking, eq(codTracking.orderId, orders.id))
        .where(eq(orders.id, id))
        .get();

    const [order, items, latestShipments, refundAttemptViews, supportRequests, promotionRows, paymentAttempts] = await Promise.all([
        orderRead,
        db
            .select({
                id: orderItems.id,
                productId: orderItems.productId,
                variantId: orderItems.variantId,
                quantity: orderItems.quantity,
                productName: orderItems.productName,
                productImageObjectKey: publishedMediaObjectKey(),
                productImageStatus: media.status,
                variantLabel: orderItems.variantLabel,
                buyerText: orderItems.buyerText,
                inventoryTracked: orderItems.inventoryTracked,
                unitPriceMinor: orderItems.unitPriceMinor,
                lineSubtotalMinor: orderItems.lineSubtotalMinor,
                discountAmountMinor: orderItems.discountAmountMinor,
                taxableAmountMinor: orderItems.taxableAmountMinor,
                taxAmountMinor: orderItems.taxAmountMinor,
                fulfillmentType: orderItems.fulfillmentType,
                fulfilledQuantity: orderItems.fulfilledQuantity,
                properties: currentLineEntries,
                propertiesPriceMinor: orderItems.propertiesPriceMinor,
                baseUnitPriceMinor: orderItems.baseUnitPriceMinor,
                refundedQuantity: refundedUnitsSql(),
                returnOwedQuantity: returnOwedUnitsSql(),
                loweredMinor: loweredMinorSql(),
                loweredQuantity: loweredUnitsSql(),
                fulfillableQuantity: unitsLeftSql(),
            })
            .from(orderItems)
            .leftJoin(media, eq(media.id, orderItems.productImageMediaId))
            .where(eq(orderItems.orderId, id))
            .orderBy(...orderLineOrder()),
        db
            .select({
                orderId: deliveryShipments.orderId,
                id: deliveryShipments.id,
                providerId: deliveryShipments.providerId,
                providerType: deliveryShipments.providerType,
                status: deliveryShipments.status,
                rawStatus: deliveryShipments.rawStatus,
                metadata: deliveryShipments.metadata,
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
            .where(eq(deliveryShipments.orderId, id))
            .orderBy(waitsForStaffFirst, desc(deliveryShipments.createdAt), desc(deliveryShipments.id))
            .limit(1),
        listOrderRefundAttempts(db, id),
        listOrderSupportRequests(db, id),
        listOrderDiscountLines(db, id),
        listOrderPaymentSessionAttempts(db, id),
    ]);

    if (!order) return null;
    // A second wave keeps the read within six simultaneous D1 connections.
    const [orderExtras, fulfillments, conversation, appRiskRows, holdsByOrder] = await Promise.all([
        // D1 refuses a result set over 100 columns, so the order row is read in two statements on its key.
        db
            .select({
                // The facts the order's actions are decided by, in this same statement.
                ...orderActionFactsSelection(),
                expectedDelivery: orders.expectedDelivery,
                // The money chain (MARKETS-DESIGN D3): shown when the buyer paid in another currency.
                shopCurrency: orders.shopCurrency,
                fxRate: orders.fxRate,
                fxSource: orders.fxSource,
                fxAsOf: sql<number | null>`CAST(${orders.fxAsOf} AS INTEGER)`,
                fxLockedUntil: sql<number | null>`CAST(${orders.fxLockedUntil} AS INTEGER)`,
                subtotalShopMinor: orders.subtotalShopMinor,
                shippingShopMinor: orders.shippingShopMinor,
                discountShopMinor: orders.discountShopMinor,
                taxShopMinor: orders.taxShopMinor,
                totalShopMinor: orders.totalShopMinor,
                // Where the order's stock leaves from: its own location, else the default.
                effectiveFulfillmentLocationId: sql<string | null>`COALESCE(${orders.fulfillmentLocationId}, (
                    SELECT ${inventoryLocations.id} FROM ${inventoryLocations}
                    WHERE ${inventoryLocations.isDefault} = 1 AND ${inventoryLocations.status} = 'active'
                ))`,
                effectiveFulfillmentLocationName: sql<string | null>`(
                    SELECT ${inventoryLocations.name} FROM ${inventoryLocations}
                    WHERE ${inventoryLocations.id} = COALESCE(${orders.fulfillmentLocationId}, (
                        SELECT default_location.id FROM ${inventoryLocations} AS default_location
                        WHERE default_location.is_default = 1 AND default_location.status = 'active'
                    ))
                )`,
                // The record the order is filed under: its title can differ from the order's own name.
                recordId: customers.id,
                recordName: customers.name,
                recordPhone: customers.phone,
                recordAccountClaimedAt: customers.accountClaimedAt,
                recordOrigin: customers.origin,
                buyerHistoryData: orderRiskHistorySql(),
                inventoryAction: orders.inventoryAction,
                beyondMinor: beyondTotalMinorSql(),
                notChargedMinor: returnedNotChargedMinorSql(),
                tagsJson: sql<string>`(SELECT coalesce(json_group_array(${orderTagLinks.tag}), '[]') FROM ${orderTagLinks} WHERE ${qualifiedColumn(orderTagLinks.orderId)} = ${qualifiedColumn(orders.id)})`,
                ...moneyDecidedSelection(),
                // Moves with every line of the timeline (a note has no other mark on the order), so an open page knows to re-read.
                latestEventId: sql<string | null>`(
                    SELECT latest.id FROM ${orderEvents} AS latest WHERE latest.order_id = ${qualifiedColumn(orders.id)}
                    ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1
                )`,
                // What the buyer asked to send back, read only while that request is open (an order has one open request at a time).
                requestedReturnData: sql<string | null>`CASE WHEN EXISTS (
                    SELECT 1 FROM ${orderSupportRequests}
                    WHERE ${qualifiedColumn(orderSupportRequests.orderId)} = ${qualifiedColumn(orders.id)}
                        AND ${qualifiedColumn(orderSupportRequests.type)} = 'return' AND ${qualifiedColumn(orderSupportRequests.activeKey)} IS NOT NULL
                ) THEN (
                    SELECT asked.data FROM ${orderEvents} AS asked
                    WHERE asked.order_id = ${qualifiedColumn(orders.id)} AND asked.kind = 'request_submitted'
                    ORDER BY asked.created_at DESC, asked.id DESC LIMIT 1
                ) END`,
                // Why a refund's cancel left the stock held (its latest `stock_held` line), read only for such an order.
                stockHeldData: sql<string | null>`CASE WHEN ${qualifiedColumn(orders.status)} = 'cancelled' AND ${qualifiedColumn(orders.inventoryAction)} IN ('reserved', 'deducted') THEN (
                    SELECT held.data FROM ${orderEvents} AS held
                    WHERE held.order_id = ${qualifiedColumn(orders.id)} AND held.kind = 'stock_held'
                    ORDER BY held.created_at DESC, held.id DESC LIMIT 1
                ) END`,
            })
            .from(orders)
            .leftJoin(customers, eq(customers.id, orders.customerId))
            .where(eq(orders.id, id))
            .get(),
        listAdminOrderFulfilments(db, id, order.currencyDecimalPlaces, order.status),
        findOrderConversationForStaff(db, id),
        selectOrderAppFactRows(db, [id], ["app_risk"]).all() as Promise<OrderAppFactRow[]>,
        listOrderHolds(db, [id]),
    ]);
    if (!orderExtras) return null;
    const toReturn = moneyToReturnOf({ ...order, ...orderExtras });
    const {
        recordId,
        recordName,
        recordPhone,
        recordAccountClaimedAt,
        recordOrigin,
        buyerHistoryData,
        effectiveFulfillmentLocationId,
        effectiveFulfillmentLocationName,
        shopCurrency,
        fxRate,
        fxSource,
        fxAsOf,
        fxLockedUntil,
        subtotalShopMinor,
        shippingShopMinor,
        discountShopMinor,
        taxShopMinor,
        totalShopMinor,
        inventoryAction,
        stockHeldData,
        requestedReturnData,
        latestEventId,
    } = orderExtras;
    const customerRecord = recordId && recordName !== null && recordPhone !== null
        ? { id: recordId, name: recordName, phone: recordPhone, accountClaimedAt: recordAccountClaimedAt, origin: recordOrigin }
        : undefined;

    const formattedItems = items.map((item) => ({
        id: item.id,
        productId: item.productId,
        variantId: item.variantId,
        quantity: item.quantity,
        price: fromMinor(item.unitPriceMinor, order.currencyDecimalPlaces),
        productName: item.productName || null,
        productImage:
            item.productImageObjectKey &&
            (item.productImageStatus === "ready" || item.productImageStatus === "trashed")
                ? storedObjectKeyUrl(item.productImageObjectKey, { source: "order line image" })
                : null,
        variantLabel: item.variantLabel || null,
        buyerName: orderLineBuyerName(item.buyerText),
        inventoryTracked: item.inventoryTracked,
        unitPriceMinor: item.unitPriceMinor,
        lineSubtotalMinor: item.lineSubtotalMinor,
        discountAmountMinor: item.discountAmountMinor,
        taxableAmountMinor: item.taxableAmountMinor,
        taxAmountMinor: item.taxAmountMinor,
        refundedQuantity: item.refundedQuantity,
        returnOwedQuantity: item.returnOwedQuantity,
        loweredMinor: item.loweredMinor,
        loweredQuantity: item.loweredQuantity,
        fulfillableQuantity: item.fulfillableQuantity,
        ...presentOrderLineFulfilment(item, order.currencyDecimalPlaces),
    }));

    const latestShipmentRow = latestShipments[0] ?? null;
    const latestShipment: OrderShipmentSummary | null = latestShipmentRow
        ? {
            id: latestShipmentRow.id,
            providerId: latestShipmentRow.providerId,
            providerType: latestShipmentRow.providerType,
            providerName: latestShipmentRow.providerName,
            status: latestShipmentRow.status,
            rawStatus: latestShipmentRow.rawStatus,
            courierReport: heldCourierReport(latestShipmentRow),
            externalId: latestShipmentRow.externalId,
            trackingId: latestShipmentRow.trackingId,
            lastChecked: unixToDate(latestShipmentRow.lastChecked),
            updatedAt: unixToDate(latestShipmentRow.updatedAt) ?? new Date(),
            createdAt: unixToDate(latestShipmentRow.createdAt) ?? new Date(),
        }
        : null;
    const charges = await readOrderCharges(db, order);
    const nowSeconds = Math.floor(Date.now() / 1000);
    // What the returned items still owed for paid for delivery: suggested with their refund. Not while their price is
    // owed only in part, for the rest lowered what the buyer had to pay: more than that part would be asked again.
    const owedPriceMinor = items.reduce((sum, item) => sum + refundLineValueMinor(item, item.returnOwedQuantity, order.pricesIncludeTax), 0);
    const returnDeliveryShareMinor = order.returnOwedMinor > 0 && order.returnOwedMinor >= owedPriceMinor
        ? await returnedDeliveryShareMinor(db, order, items)
        : 0;
    const {
        paymentRecoveryApplicable: _paymentRecoveryApplicable,
        codStatus: _codStatus,
        codDeliveryAttempts: _codDeliveryAttempts,
        returnOwedMinor: _returnOwedMinor,
        refundedMinor: _refundedMinor,
        paymentTermsDays: _paymentTermsDays,
        paymentDueAt: _paymentDueAt,
        visitJson,
        ...publicOrder
    } = omitOrderEditEvidence(order);
    const shopAmount = (minor: number) => fromMinor(minor, getDecimalPlaces(shopCurrency));
    const shipmentRecovery = buildShipmentRecoverySummary(order, latestShipment, nowSeconds);
    const paymentRecovery = buildPaymentRecoverySummary(order, paymentAttempts, nowSeconds);
    const activeRefundOperation = summarizeActiveRefundOperation(refundAttemptViews, "admin");
    const actions = orderActionsFromFacts(orderExtras, nowSeconds);

    return {
        ...publicOrder,
        cashAtDoor: order.codStatus !== null || Boolean(order.hasPaymentPlan),
        // An invoice's terms, due date and whether it is overdue (null when not paid by invoice).
        paymentTerms: presentBuyerPaymentTerms(order),
        attributes: readCheckoutAttributes(order.attributes),
        ...orderMoneyAmounts(order),
        moneyChain: order.currencyCode && shopCurrency && order.currencyCode !== shopCurrency
            ? {
                shopCurrencyCode: shopCurrency,
                rate: fxRate,
                source: fxSource,
                asOf: fxAsOf ? new Date(fxAsOf * 1_000).toISOString() : null,
                lockedUntil: fxLockedUntil ? new Date(fxLockedUntil * 1_000).toISOString() : null,
                subtotalShopAmount: shopAmount(subtotalShopMinor),
                shippingShopAmount: shopAmount(shippingShopMinor),
                discountShopAmount: shopAmount(discountShopMinor),
                taxShopAmount: shopAmount(taxShopMinor),
                totalShopAmount: shopAmount(totalShopMinor),
            }
            : null,
        ...presentOrderListFacts(order),
        visit: presentOrderVisit(visitJson),
        overpaid: fromMinor(toReturn.beyondMinor, order.currencyDecimalPlaces),
        failedRefund: fromMinor(toReturn.triedMinor, order.currencyDecimalPlaces),
        moneyToReturn: fromMinor(toReturn.minor, order.currencyDecimalPlaces),
        tags: (JSON.parse(orderExtras.tagsJson) as string[]).sort(),
        returnedNotCharged: fromMinor(orderExtras.notChargedMinor, order.currencyDecimalPlaces),
        returnDeliveryShare: fromMinor(returnDeliveryShareMinor, order.currencyDecimalPlaces),
        pickup: presentOrderPickup({
            shippingMethodKind: order.shippingMethodKind,
            pickupAddress: order.pickupAddress,
            pickupHours: order.pickupHours,
            pickupReadyAt: order.pickupReadyAt,
        }),
        expectedDelivery: readDeliveryPromise(orderExtras.expectedDelivery),
        fulfillments,
        conversation,
        createdAt: new Date(order.createdAt * 1000),
        updatedAt: new Date(order.updatedAt * 1000),
        deletedAt: order.deletedAt ? new Date(order.deletedAt * 1000) : null,
        charges,
        discounts: promotionRows.map((row) => ({
            source: row.appId ? "app" as const : "promotion" as const,
            promotionId: row.promotionId,
            appId: row.appId,
            appName: row.appName,
            name: row.title,
            code: row.code,
            method: row.method,
            kind: row.kind,
            amount: fromMinor(row.amountMinor + row.shippingAmountMinor, order.currencyDecimalPlaces),
            shippingAmount: fromMinor(row.shippingAmountMinor, order.currencyDecimalPlaces),
        })),
        /** Apps' advisory risk checks, newest first: shown to the merchant, never acted on. */
        appRiskChecks: resolveOrderAppFacts(appRiskRows).riskChecks.map((check) => ({
            appId: check.pluginId,
            appName: check.appName,
            level: check.level,
            reasons: check.reasons,
            checkedAt: check.checkedAt,
        })),
        holds: (holdsByOrder.get(id) ?? []).map((hold) => ({
            id: hold.id,
            appId: hold.pluginId,
            appName: hold.appName,
            reason: hold.reason,
            placedAt: new Date(hold.createdAt * 1000),
            releasedAt: hold.releasedAt === null ? null : new Date(hold.releasedAt * 1000),
        })),
        items: formattedItems,
        itemCount: formattedItems.length,
        latestShipment,
        shipmentRecovery,
        refundAttempts: refundAttemptViews,
        activeRefundOperation,
        supportRequests: supportRequests.map((request) => request.active && request.type === "return" ? { ...request, items: requestedReturnItems(requestedReturnData) } : request),
        paymentRecovery,
        actions,
        editReadiness: buildOrderEditReadiness(order),
        fulfillmentLocation: effectiveFulfillmentLocationId && effectiveFulfillmentLocationName
            ? {
                id: effectiveFulfillmentLocationId,
                name: effectiveFulfillmentLocationName,
                explicit: order.fulfillmentLocationId !== null,
            }
            : null,
        customerRecord: customerRecord
            ? { id: customerRecord.id, name: customerRecord.name, phone: customerRecord.phone, kind: customerKind(customerRecord) }
            : null,
        buyerHistory: parseOrderRiskHistory(buyerHistoryData),
        stockHeld: presentStockHeld(order.status, inventoryAction, stockHeldData),
        latestEventId,
    };
}

/** The lines a return request named; none when it was made without them. */
function requestedReturnItems(data: string | null): Array<{ orderItemId: string; quantity: number }> {
    const items = data ? (JSON.parse(data) as { items?: Array<{ orderItemId: string; quantity: number }> }).items : null;
    return items ?? [];
}

/**
 * A cancelled order that still holds its stock (a refund's cancel the
 * location refused): why, and which SKUs. Staff put it back by applying the
 * cancel's stock again (the status change to cancelled). Null otherwise.
 */
export function presentStockHeld(
    status: string,
    inventoryAction: string,
    data: string | null,
): { reason: StockHeldReason; skus: string[] } | null {
    if (status !== "cancelled" || (inventoryAction !== "reserved" && inventoryAction !== "deducted")) return null;
    let parsed: { reason?: unknown; skus?: unknown } = {};
    try {
        parsed = data ? JSON.parse(data) as typeof parsed : {};
    } catch {
        parsed = {};
    }
    const reason = (STOCK_HELD_REASONS as readonly unknown[]).includes(parsed.reason) ? parsed.reason as StockHeldReason : "refused";
    const skus = Array.isArray(parsed.skus) ? parsed.skus.filter((sku): sku is string => typeof sku === "string") : [];
    return { reason, skus };
}
