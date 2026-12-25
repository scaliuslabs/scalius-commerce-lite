// Editing an order's customer and delivery details.
import { buildBatchGuard, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { orders, customerAddresses, customers, deliveryShipments, firstCustomerAddressId, FulfillmentStatus } from "@scalius/database/schema";
import { sql, eq, inArray, isNull, and } from "drizzle-orm";
import { customerAddressColumns, guestRecordForContact, insertCustomer, resolveAddress } from "../../customers";
import { orderAddressInput, orderShippingAddressColumns } from "../shipping-address";
import { orderBillingAddressColumns, resolveStaffBillingAddress } from "../billing-address";
import { nanoid } from "nanoid";
import type { OrderDetailsEditInput } from "../validation";
import { NotFoundError, ConflictError, OrderRevisionConflictError, ValidationError } from "@scalius/core/errors";
import { orderWriteConflict } from "../../order-kernel";
import { buildOrderEventInsert, newOrderEventId } from "../timeline";
import { readTypedPhone } from "../../settings";
import { getOrderEditReadiness, orderEditLockMessage } from "./readiness";
import { type SQLiteBatchItem, OPEN_ORDER_STATUSES, parcelOutCondition, updateCustomerStatsService } from "./shared";

const ORDER_DETAILS_GUARD_MARKER = "order_details_conflict";

const ORDER_DETAIL_FIELDS = [
    "customerName",
    "customerPhone",
    "customerEmail",
    "shippingAddress",
    "shippingAddressLine2",
    "shippingCountryCode",
    "shippingDependentLocality",
    "shippingLocality",
    "shippingAdminArea",
    "shippingPostalCode",
    "shippingCompany",
    "shippingName",
    "shippingPhone",
    "shippingValidationSkipped",
    "city",
    "zone",
    "area",
    "billingSameAsShipping",
    "billingName",
    "billingCompany",
    "billingAddress",
    "billingAddressLine2",
    "billingCountryCode",
    "billingDependentLocality",
    "billingLocality",
    "billingAdminArea",
    "billingPostalCode",
    "billingPhone",
    "billingValidationSkipped",
] as const;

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
 * Corrects the customer, delivery and billing details of an order that has
 * not shipped (the phone-confirmation call; an app's `orders.update`). Money,
 * items and tax snapshots are untouched: the delivery charge and tax stay as
 * placed. A changed phone links the order to that phone's customer. An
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
): Promise<{ id: string; version: number; changedFields: string[] }> {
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
    const changedFields = ORDER_DETAIL_FIELDS.filter((field) =>
        field in next && (order[field] ?? null) !== ((next as Record<string, unknown>)[field] ?? null));
    if (changedFields.length === 0) return { id: orderId, version: order.version, changedFields: [] };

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
            totalOrders: 1,
            lastOrderAt: sql`unixepoch()`,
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
        customerId,
        version: resultingVersion,
        updatedAt: sql`unixepoch()`,
    }).where(editable).returning({ id: orders.id })) - 1;
    statements.push(buildOrderEventInsert(db, {
        // Time-sortable, so it reads in order with the lines around it; the version guard
        // below (and the edit's own) lets it land once, with the revision this edit made.
        id: newOrderEventId(),
        orderId,
        kind: "details_edited",
        actorId,
        data: { fields: changedFields },
    }, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${orderId} AND ${orders.version} = ${resultingVersion})`));
    let results: unknown[][];
    try {
        results = await safeBatch(db, statements as never) as unknown[][];
    } catch (error) {
        if (isBatchGuardError(error, ORDER_DETAILS_GUARD_MARKER)) {
            throw await orderWriteConflict(db, orderId, data.expectedVersion);
        }
        throw error;
    }
    if ((results[updateIndex] ?? []).length === 0) {
        throw await orderWriteConflict(db, orderId, data.expectedVersion);
    }
    if (order.customerId) await updateCustomerStatsService(db, order.customerId);
    if (customerId && customerId !== order.customerId) await updateCustomerStatsService(db, customerId);
    return { id: orderId, version: resultingVersion, changedFields: [...changedFields] };
}
