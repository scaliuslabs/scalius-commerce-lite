// Editing an order's customer and delivery details.
import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import { orders, orderItems, orderTaxSnapshots, customerAddresses, customers, deliveryShipments, firstCustomerAddressId, FulfillmentStatus } from "@scalius/database/schema";
import { sql, eq, inArray, isNull, and } from "drizzle-orm";
import { customerAddressColumns, guestRecordForContact, insertCustomer, resolveAddress, trustOrderPhones } from "../../customers";
import { orderAddressInput, orderShippingAddressColumns } from "../shipping-address";
import { orderBillingAddressColumns, resolveStaffBillingAddress } from "../billing-address";
import { fromMinor } from "@scalius/shared/money";
import { nanoid } from "nanoid";
import type { OrderDetailsEditInput } from "../validation";
import { ledgerTotalsCondition, NO_PAYMENTS, paymentLedgerTotalsSql, requestSessionCancelStatement, type PaymentLedgerTotals } from "../../payments";
import { NotFoundError, ConflictError, OrderRevisionConflictError, ValidationError } from "@scalius/core/errors";
import { orderWriteConflict, writeOrderRows } from "../../order-kernel";
import { buildOrderEventInsert, newOrderEventId } from "../timeline";
import { priceIncrementForCurrency, readTypedPhone } from "../../settings";
import { readStoreCurrency } from "../../markets";
import { getOrderEditReadiness, orderEditLockMessage } from "./readiness";
import {
    deliveryChargeAt, deliveryChargeLockSql, deliveryDestinationOf, deliveryIsDiscounted, deliveryTimelineData,
    offeredMethodColumns, rechargeOrder, type DeliveryChargeChange, type DeliveryChargeLock, type RechargedOrder,
} from "./delivery-charge";
import { changedOrderDetails } from "./detail-fields";
import { type SQLiteBatchItem, OPEN_ORDER_STATUSES, parcelOutCondition } from "./shared";

const ORDER_DETAILS_GUARD_MARKER = "order_details_conflict";

/** The input fields of the shipping address: any one sent replaces the order's address. */
const SHIPPING_INPUT_FIELDS = [
    "shippingCountryCode",
    "shippingAddress",
    "shippingAddressLine2",
    "shippingDependentLocality",
    "shippingLocality",
    "shippingAdminArea",
    "shippingPostalCode",
    "shippingCompany",
    "city",
    "zone",
    "area",
] as const satisfies ReadonlyArray<keyof OrderDetailsEditInput>;

/**
 * What the new address does to the order's delivery charge, whether or not
 * the edit took it. All amounts are minor units of the order's currency.
 */
export interface OrderDeliveryChange extends DeliveryChargeChange {
    /** The order after this edit: its new charge, or the one it kept. */
    applied: boolean;
    /** Why the total can't move although the address can; null when it can. */
    locked: DeliveryChargeLock | null;
    /** The order's money with the offered charge; null when there is no offer or it can't be taken. */
    after: Pick<RechargedOrder, "totalAmountMinor" | "balanceDueMinor" | "giveBackMinor"> | null;
}

const DELIVERY_LOCK_MESSAGES: Record<DeliveryChargeLock, string> = {
    invoice: "This order's invoice is issued, so its delivery charge can't change.",
    deposit: "This order is paid with a deposit, so its delivery charge can't change.",
    refunded: "This order has a refund or a return, so its delivery charge can't change.",
    held: "The customer's card is held for the old total. Charge it or release it at the payment provider first, then change the delivery charge.",
    paying: "The customer is paying for this order right now. Try again in a few minutes.",
    tax: "This order's tax was worked out by a tax app, so its delivery charge can't change.",
    discount: "A discount pays for this order's delivery, so its delivery charge can't change.",
    cash: "The new total can't be paid in cash, so the delivery charge can't change.",
};

/** The offer for the order at its new address, and its money with it. */
async function planDeliveryChange(
    db: Database,
    order: typeof orders.$inferSelect,
    address: Parameters<typeof deliveryDestinationOf>[0],
): Promise<{ change: OrderDeliveryChange; recharged: RechargedOrder | null; ledger: PaymentLedgerTotals } | null> {
    const lines = await db.select({
        productId: orderItems.productId, variantId: orderItems.variantId, quantity: orderItems.quantity,
        unitPriceMinor: orderItems.unitPriceMinor, fulfillmentType: orderItems.fulfillmentType,
    }).from(orderItems).where(eq(orderItems.orderId, order.id));
    const found = await deliveryChargeAt(db, order, deliveryDestinationOf(address), lines);
    if (!found) return null;
    const [facts, tax, store] = await Promise.all([
        db.select({ locked: deliveryChargeLockSql(order.id), ...paymentLedgerTotalsSql(order.id) }).from(orders).where(eq(orders.id, order.id)).get(),
        db.select({ rateSnapshot: orderTaxSnapshots.rateSnapshot, pricesIncludeTax: orderTaxSnapshots.pricesIncludeTax })
            .from(orderTaxSnapshots).where(eq(orderTaxSnapshots.orderId, order.id)).get(),
        readStoreCurrency(db),
    ]);
    const ledger = facts ?? { locked: null, ...NO_PAYMENTS };
    // A discount that pays for delivery: its record holds the amount, and the buyer was promised it.
    const fixed = ledger.locked ?? (!tax ? "tax" as const : deliveryIsDiscounted(tax.rateSnapshot) ? "discount" as const : null);
    const asked = found.offered && !fixed && tax
        ? rechargeOrder(order, tax, ledger, found.offered.amountMinor, priceIncrementForCurrency(store, order.currencyCode))
        : null;
    const locked = fixed ?? (asked?.cashIssue ? "cash" as const : null);
    const recharged = locked ? null : asked;
    return {
        change: {
            ...found,
            applied: false,
            locked,
            after: recharged && {
                totalAmountMinor: recharged.totalAmountMinor, balanceDueMinor: recharged.balanceDueMinor, giveBackMinor: recharged.giveBackMinor,
            },
        },
        recharged,
        ledger,
    };
}

/**
 * Corrects the customer, delivery and billing details of an order that has
 * not shipped (the phone-confirmation call; an app's `orders.update`). Items
 * and their tax stay as placed. So does the delivery charge, unless the new
 * address belongs to another delivery method and `deliveryCharge: "update"`
 * takes its charge: the order's total, what is due or to give back and its
 * payment state follow in the same batch, at the tax rates it was placed
 * with. The answer says what the new address costs either way; `dryRun`
 * answers it and writes nothing. A changed phone links the order to that phone's customer. An
 * omitted contact field keeps the order's; an edit that sends no shipping
 * field keeps the stored delivery address, and one that sends no billing
 * field keeps the billing address. The timeline line (`details_edited`,
 * naming the fields) is written in the same batch, by `actorId` (a staff id,
 * or `app:<id>`). A stale `expectedVersion` is `order_revision_conflict`.
 */
export async function updateOrderDetails(
    db: Database,
    orderId: string,
    data: OrderDetailsEditInput,
    actorId: string | null = null,
): Promise<{ id: string; version: number; changedFields: string[]; deliveryChange: OrderDeliveryChange | null }> {
    const order = await db.select().from(orders)
        .where(and(eq(orders.id, orderId), isNull(orders.deletedAt)))
        .get();
    if (!order) throw new NotFoundError("Order not found");
    if (order.version !== data.expectedVersion) throw new OrderRevisionConflictError();
    const readiness = await getOrderEditReadiness(db, orderId);
    if (!readiness?.details.allowed) {
        throw new ConflictError(orderEditLockMessage(readiness?.details.reason ?? null));
    }
    // Only an order that ships carries an address (Wave A §2.7). Its market
    // stays the one it was placed in; only the address snapshot changes.
    const ships = order.requiresShipping !== false;
    const sendsShipping = SHIPPING_INPUT_FIELDS.some((field) => data[field] !== undefined);
    if (!ships && sendsShipping) {
        throw new ValidationError("This order ships nothing, so it takes no delivery address.", {
            issues: [{ path: ["shippingAddress"], message: "This order ships nothing, so it takes no delivery address." }],
        });
    }
    const customerName = data.customerName === undefined ? order.customerName : data.customerName.trim();
    // The phone the order has is kept as it is, even from a country the store no longer accepts.
    const customerPhone = data.customerPhone === undefined || data.customerPhone === order.customerPhone
        ? order.customerPhone
        : await readTypedPhone(db, data.customerPhone);
    const customerEmail = data.customerEmail === undefined
        ? order.customerEmail
        : data.customerEmail?.trim().toLowerCase() || null;
    if (ships && sendsShipping && !data.shippingAddress?.trim()) {
        throw new ValidationError("Enter the delivery address, city and thana.");
    }
    const address = ships && sendsShipping
        ? await resolveAddress(db, orderAddressInput(data), { skipValidation: data.skipAddressValidation === true })
        : null;
    const sendsBilling = data.billingSameAsShipping !== undefined || data.billingCountryCode !== undefined;
    const billing = sendsBilling
        ? resolveStaffBillingAddress(data, { ships, skipValidation: data.skipAddressValidation === true })
        : undefined;
    const next = {
        customerName,
        customerPhone,
        customerEmail,
        // The recipient and phone stay the contact's unless they differed before.
        ...(address ? orderShippingAddressColumns(
            { ...address, name: order.shippingName, phone: order.shippingPhone },
            { name: customerName, phone: customerPhone },
        ) : {}),
        ...(billing === undefined ? {} : orderBillingAddressColumns(billing, { name: customerName, phone: customerPhone })),
        // A separate billing address keeps the name it had unless the edit names one,
        // and always the phone it had: no edit sends a billing phone.
        ...(billing?.address ? {
            ...(data.billingName === undefined ? { billingName: order.billingName } : {}),
            billingPhone: order.billingPhone,
        } : {}),
    };
    const changedFields = changedOrderDetails(order, next);
    const planned = address ? await planDeliveryChange(db, order, next as Parameters<typeof deliveryDestinationOf>[0]) : null;
    if (data.dryRun) return { id: orderId, version: order.version, changedFields, deliveryChange: planned?.change ?? null };
    const recharged = data.deliveryCharge === "update" ? planned?.recharged ?? null : null;
    if (data.deliveryCharge === "update" && planned && !recharged) {
        const { locked } = planned.change;
        throw new ConflictError(locked ? DELIVERY_LOCK_MESSAGES[locked] : "No delivery method serves this address.", { reason: locked ? `delivery_charge_${locked}` : "delivery_charge_no_method" });
    }
    if (recharged && data.expectedDeliveryMinor !== undefined && data.expectedDeliveryMinor !== recharged.shippingAmountMinor) {
        throw new ConflictError("The delivery charge for this address changed. Review it again.", { reason: "delivery_charge_changed" });
    }
    const deliveryChange = planned && { ...planned.change, applied: recharged !== null };
    if (changedFields.length === 0 && !recharged) return { id: orderId, version: order.version, changedFields: [], deliveryChange };

    let customerId = order.customerId;
    let newCustomerId: string | null = null;
    // An order an account owns stays filed under that account; a contact
    // edit only changes the order's own contact snapshot.
    if (!order.accountOwnerCustomerId && (customerPhone !== order.customerPhone || !customerId)) {
        const existingCustomer = await db.select({ id: customers.id }).from(customers)
            // A phoneless order (an email-only checkout) is filed by its email, as at checkout.
            .where(guestRecordForContact({ phone: customerPhone, email: customerEmail })).get();
        customerId = existingCustomer?.id ?? `cust_${nanoid()}`;
        if (!existingCustomer) newCustomerId = customerId;
    }

    const resultingVersion = order.version + 1;
    // The edit's own predicate, proven first: a change landing after the pre-read refuses
    // the batch before it creates a customer or an address no order will point at.
    const editable = and(
        eq(orders.id, orderId),
        eq(orders.version, order.version),
        isNull(orders.archivedAt),
        inArray(orders.status, [...OPEN_ORDER_STATUSES]),
        eq(orders.fulfillmentStatus, FulfillmentStatus.PENDING),
        isNull(orders.shipmentClaimId),
        sql`NOT EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.orderId} = ${orderId} AND ${parcelOutCondition()})`,
        // New money only on the payments and documents it was worked out from.
        ...(recharged && planned ? [ledgerTotalsCondition(orderId, planned.ledger), sql`${deliveryChargeLockSql(orderId)} IS NULL`] : []),
    );
    const statements: SQLiteBatchItem[] = [
        buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${editable})`, ORDER_DETAILS_GUARD_MARKER),
    ];
    if (newCustomerId) {
        statements.push(insertCustomer(db, {
            id: newCustomerId,
            name: next.customerName,
            email: next.customerEmail,
            phone: next.customerPhone,
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        }));
        // The new record's address book starts with the address this edit sends, as at checkout.
        if (address) {
            statements.push(db.insert(customerAddresses).values({
                id: firstCustomerAddressId(newCustomerId),
                customerId: newCustomerId,
                isDefault: true,
                ...customerAddressColumns(address),
                createdAt: sql`unixepoch()`,
                updatedAt: sql`unixepoch()`,
            }));
        }
    }
    const updateIndex = statements.push(db.update(orders).set({
        ...next,
        ...(recharged && planned?.change.offered ? {
            ...offeredMethodColumns(planned.change.offered),
            shippingAmountMinor: recharged.shippingAmountMinor,
            taxAmountMinor: recharged.taxAmountMinor,
            totalAmountMinor: recharged.totalAmountMinor,
            ...recharged.shop,
            paidAmountMinor: recharged.paidAmountMinor,
            balanceDueMinor: recharged.balanceDueMinor,
            disputedMinor: recharged.disputedMinor,
            paymentStatus: recharged.paymentStatus,
        } : {}),
        customerId,
        version: resultingVersion,
        updatedAt: sql`unixepoch()`,
    }).where(eq(orders.id, orderId)).returning({ id: orders.id })) - 1;
    const landed = sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${orderId} AND ${orders.version} = ${resultingVersion})`;
    // A number typed again is read with its country: any doubt was about the one it replaces.
    if (customerPhone !== order.customerPhone) statements.push(trustOrderPhones(db, sql`SELECT ${orderId} WHERE ${landed}`) as SQLiteBatchItem);
    if (recharged) {
        statements.push(
            db.update(orderTaxSnapshots).set({ rateSnapshot: recharged.rateSnapshot }).where(and(eq(orderTaxSnapshots.orderId, orderId), landed)),
            // A payment page the buyer left open asks for the old total: it closes with the change.
            requestSessionCancelStatement(db, orderId, landed),
        );
    }
    statements.push(buildOrderEventInsert(db, {
        // Time-sortable, so it reads in order with the lines around it; the version guard
        // below (and the edit's own) lets it land once, with the revision this edit made.
        id: newOrderEventId(),
        orderId,
        kind: "details_edited",
        actorId,
        data: {
            fields: changedFields,
            ...(recharged ? {
                ...deliveryTimelineData(order, recharged.shippingAmountMinor, planned?.change.offered?.methodName ?? null),
                previousTotal: fromMinor(order.totalAmountMinor, order.currencyDecimalPlaces),
                total: fromMinor(recharged.totalAmountMinor, order.currencyDecimalPlaces),
            } : {}),
        },
    }, landed));
    let results: unknown[][];
    try {
        results = await writeOrderRows(db, orderId, statements) as unknown[][];
    } catch (error) {
        if (isBatchGuardError(error, ORDER_DETAILS_GUARD_MARKER)) {
            throw await orderWriteConflict(db, orderId, data.expectedVersion);
        }
        throw error;
    }
    if ((results[updateIndex] ?? []).length === 0) {
        throw await orderWriteConflict(db, orderId, data.expectedVersion);
    }
    return { id: orderId, version: resultingVersion, changedFields, deliveryChange };
}
