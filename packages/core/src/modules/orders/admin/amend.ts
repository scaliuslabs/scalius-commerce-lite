// Manual COD order amendments: preview and confirm a line change under the order version.
import { buildBatchGuard, holdRows, isBatchGuardError, type Database } from "@scalius/database/client";
import {
    firstCustomerAddressId,
    orders,
    orderItems,
    currentLineEntries,
    orderAmendments,
    orderInvoices,
    orderReturns,
    orderTaxSnapshots,
    orderItemTaxSnapshots,
    customerAddresses,
    customers,
    customerHistory,
    deliveryShipments,
    codTracking,
    refundAttempts,
    paymentPlans,
    orderCharges,
    orderDiscountAllocations,
    orderEvents,
    orderLineMessages,
    OrderStatus,
    PaymentMethod,
    PaymentStatus,
    FulfillmentStatus,
    productVariants,
} from "@scalius/database/schema";
import {
    prepareStockReservationBatch,
    prepareReservedStockReleaseBatch,
    isInventoryReservationConflictError,
    isPreparedReservedStockReleaseConflictError,
    type ReservationEntry,
} from "../../inventory";
import { sql, eq, inArray, isNull, and } from "drizzle-orm";
import { customerAddressColumns, guestRecordForContact, insertCustomer, trustOrderPhones, type ResolvedAddress } from "../../customers";
import { orderLineBuyerText, orderChargesMinor, readOrderLineBuyerText, nothingHandedOverCondition, orderWriteConflict, selectOrderCharges, writeOrderRows } from "../../order-kernel";
import { orderShippingAddressColumns, resolveOrderAddress } from "../shipping-address";
import {
    orderBillingAddressColumns,
    resolveStaffBillingAddress,
    type OrderBillingAddressInput,
} from "../billing-address";
import type { OrderBillingAddressFields } from "../types";
import { fromMinor } from "@scalius/shared/money";
import { orderShopAmounts } from "@scalius/shared/money-chain";
import { nanoid } from "nanoid";
import type {
    ConfirmManualOrderAmendmentInput,
    PreviewManualOrderAmendmentInput,
} from "../validation";
import { AppError, NotFoundError, OrderRevisionConflictError, ValidationError, ConflictError, ServiceUnavailableError } from "@scalius/core/errors";
import { buildOrderEventInsert, newOrderEventId, recordOrderEvent } from "../timeline";
import { currentWarrantyRevisionSql } from "../commit-order";
import { paymentTakenCondition, paymentUnderwayCondition, requestSessionCancelStatement, resolveOrderCurrencySnapshot } from "../../payments";
import { readTypedPhone } from "../../settings";
import type { TaxQuote, TaxQuoteCustomer } from "../../tax/browser";
import type { AppProviders } from "../../../integrations/provider-port";
import { changedTaxDocumentStatements, orderItemTaxSnapshotColumns, orderTaxSnapshotColumns } from "../../tax";
import { sha256Hex } from "@scalius/shared/hash";
import { requireAttemptPrincipal, stableStringify } from "./create-attempts";
import { type ManualOrderQuote, type PreparedManualOrderQuote, prepareManualOrderQuote } from "./quote";
import { listDeliveryRatesForDestination } from "../../delivery";
import { getOrderEditReadiness, orderEditLockMessage } from "./readiness";
import { deliveryChargeAt, deliveryDestinationOf, deliveryTimelineData, NO_DELIVERY_METHOD, offeredMethodColumns, type DeliveryChargeChange } from "./delivery-charge";
import { changedOrderDetails } from "./detail-fields";
import { type SQLiteBatchItem } from "./shared";

const ORDER_AMENDMENT_GUARD_MARKER = "order_amendment_conflict";

export interface ManualOrderAmendmentPreview extends ManualOrderQuote {
    orderId: string;
    expectedVersion: number;
    resultingVersion: number;
    /** What is left to collect, in minor units. */
    balanceDueMinor: number;
    /** The address belongs to another delivery method than the order's: its charge beside the one the order has. */
    deliveryChange: DeliveryChargeChange | null;
    quoteFingerprint: string;
}

export interface ManualOrderAmendmentResult {
    id: string;
    version: number;
    totalMinor: number;
    balanceDueMinor: number;
    inventoryMutationVariantIds: string[];
}

function normalizeAmendmentRequest(
    orderId: string,
    data: PreviewManualOrderAmendmentInput & { quoteFingerprint?: string },
): Record<string, unknown> {
    return {
        version: 1,
        orderId,
        expectedVersion: data.expectedVersion,
        customerName: data.customerName.trim(),
        customerPhone: data.customerPhone.trim(),
        customerEmail: data.customerEmail?.trim().toLowerCase() ?? null,
        shippingCountryCode: data.shippingCountryCode?.trim().toUpperCase() || null,
        shippingAddress: data.shippingAddress?.trim() || null,
        shippingAddressLine2: data.shippingAddressLine2?.trim() || null,
        shippingDependentLocality: data.shippingDependentLocality?.trim() || null,
        shippingLocality: data.shippingLocality?.trim() || null,
        shippingAdminArea: data.shippingAdminArea?.trim() || null,
        shippingPostalCode: data.shippingPostalCode?.trim() || null,
        shippingCompany: data.shippingCompany?.trim() || null,
        skipAddressValidation: data.skipAddressValidation === true,
        city: data.city ?? null,
        zone: data.zone ?? null,
        area: data.area ?? null,
        // Only when sent, so earlier request hashes are unchanged.
        ...(data.billingSameAsShipping !== undefined || data.billingCountryCode !== undefined
            ? {
                billing: [
                    data.billingSameAsShipping ?? null, data.billingCountryCode, data.billingName, data.billingCompany,
                    data.billingAddress, data.billingAddressLine2, data.billingDependentLocality, data.billingLocality,
                    data.billingAdminArea, data.billingPostalCode,
                ].map((value) => typeof value === "string" ? value.trim() || null : value ?? null),
            }
            : {}),
        notes: data.notes,
        items: data.items.map((item) => ({
            orderItemId: item.orderItemId ?? null,
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
            ...(item.properties && item.properties.length > 0
                ? { properties: item.properties.map((property) => [property.key, property.value]) }
                : {}),
        })),
        shippingMinor: data.shippingMinor,
        // Only when sent, so earlier request hashes are unchanged.
        ...(data.shippingMethodId !== undefined ? { shippingMethodId: data.shippingMethodId } : {}),
        discountMinor: data.discountMinor,
        quoteFingerprint: data.quoteFingerprint ?? null,
    };
}

async function buildManualOrderAmendmentQuoteFingerprint(
    taxQuote: TaxQuote,
): Promise<string> {
    return sha256Hex(stableStringify({
        version: 1,
        calculationVersion: taxQuote.calculationVersion,
        enabled: taxQuote.enabled,
        currencyCode: taxQuote.currencyCode,
        decimalPlaces: taxQuote.decimalPlaces,
        pricesIncludeTax: taxQuote.pricesIncludeTax,
        shippingTaxed: taxQuote.shippingTaxed,
        settingsVersion: taxQuote.settingsVersion,
        subtotalMinor: taxQuote.subtotalMinor,
        shippingMinor: taxQuote.shippingMinor,
        discountMinor: taxQuote.discountMinor,
        taxableMinor: taxQuote.taxableMinor,
        taxMinor: taxQuote.taxMinor,
        totalMinor: taxQuote.totalMinor,
        lines: taxQuote.lines,
        shipping: taxQuote.shipping,
        ...(taxQuote.charges?.length ? { charges: taxQuote.charges } : {}),
    }));
}

async function requireAmendableOrder(
    db: Database,
    orderId: string,
    expectedVersion: number,
) {
    const order = await db.select().from(orders)
        .where(and(eq(orders.id, orderId), isNull(orders.deletedAt), isNull(orders.archivedAt)))
        .get();
    if (!order) throw new NotFoundError("Order not found");
    if (order.version !== expectedVersion) {
        throw new OrderRevisionConflictError();
    }
    const readiness = await getOrderEditReadiness(db, orderId);
    if (!readiness?.items.allowed) {
        throw new ConflictError(orderEditLockMessage(readiness?.items.reason ?? null));
    }
    return order;
}

/**
 * Lines the merchant keeps on an amended order keep the price and buyer
 * inputs the customer agreed to; only newly added lines take today's catalog
 * price and resolve their inputs against today's schema.
 */
async function loadRetainedUnitPrices(db: Database, orderId: string) {
    const rows = await db.select({
        id: orderItems.id,
        variantId: orderItems.variantId,
        quantity: orderItems.quantity,
        unitPriceMinor: orderItems.unitPriceMinor,
        fulfillmentType: orderItems.fulfillmentType,
        properties: currentLineEntries,
        propertiesPriceMinor: orderItems.propertiesPriceMinor,
        baseUnitPriceMinor: orderItems.baseUnitPriceMinor,
    }).from(orderItems).where(eq(orderItems.orderId, orderId)).all();
    return new Map(rows.map((row) => [row.id, row]));
}

/**
 * An amendment keeps the tax exemption the order was priced with (its tax
 * snapshot), whatever the customer's exemption is now.
 */
async function amendmentTaxCustomer(db: Database, orderId: string, customerId: string | null): Promise<TaxQuoteCustomer | null> {
    if (!customerId) return null;
    const snapshot = await db.select({ taxExempt: orderTaxSnapshots.taxExempt, taxExemptionId: orderTaxSnapshots.taxExemptionId })
        .from(orderTaxSnapshots).where(eq(orderTaxSnapshots.orderId, orderId)).get();
    return { id: customerId, exemption: snapshot?.taxExempt ? { exemptionId: snapshot.taxExemptionId ?? null } : null };
}

/** The charges the order holds (its row says whether it has any: then one read). */
async function retainedCharges(db: Database, order: typeof orders.$inferSelect) {
    return orderChargesMinor(order) > 0 ? selectOrderCharges(db, [order.id]).all() : [];
}

/** An amendment keeps the order's one delivery method (Wave A §2.7). */
function amendmentDeliveryMethodKind(order: {
    shippingMethodKind: string | null;
    requiresShipping: boolean;
}): "delivery" | "pickup" | null {
    if (order.shippingMethodKind === "delivery" || order.shippingMethodKind === "pickup") {
        return order.shippingMethodKind;
    }
    // Orders placed before Wave A shipped everything.
    return order.requiresShipping ? "delivery" : null;
}

/**
 * An amendment that sends no billing address keeps the order's own: an order
 * that ships nothing stays taxed at it.
 */
function withOrderBilling<T extends OrderBillingAddressInput>(data: T, order: OrderBillingAddressFields): T {
    if (data.billingSameAsShipping !== undefined || data.billingCountryCode !== undefined) return data;
    return {
        ...data,
        billingSameAsShipping: order.billingSameAsShipping,
        billingCountryCode: order.billingCountryCode,
        billingName: order.billingName,
        billingCompany: order.billingCompany,
        billingAddress: order.billingAddress,
        billingAddressLine2: order.billingAddressLine2,
        billingDependentLocality: order.billingDependentLocality,
        billingLocality: order.billingLocality,
        billingAdminArea: order.billingAdminArea,
        billingPostalCode: order.billingPostalCode,
    };
}

/**
 * The amended order's address snapshot, checked by its country's rules
 * (staff may skip them; it stays marked); none when nothing ships.
 */
function requireAmendmentAddress(
    data: PreviewManualOrderAmendmentInput,
    prepared: Pick<PreparedManualOrderQuote, "requiresShipping" | "address" | "locationNames">,
): ResolvedAddress | null {
    if (!prepared.requiresShipping) return null;
    if (!data.shippingAddress?.trim()) throw new ValidationError("Enter the delivery address.");
    return resolveOrderAddress(
        data,
        prepared.address ? { ...prepared.address, ...prepared.locationNames } : null,
        { skipValidation: data.skipAddressValidation === true },
    );
}

/**
 * The method columns an amendment writes: a delivery method of the address
 * when the request names one, none for a charge set by hand, the order's own
 * when it names neither. A method the address does not get is refused.
 */
async function amendedDeliveryMethod(
    db: Database,
    order: typeof orders.$inferSelect,
    data: PreviewManualOrderAmendmentInput,
    requiresShipping: boolean,
): Promise<Partial<{ [Key in keyof ReturnType<typeof offeredMethodColumns>]: ReturnType<typeof offeredMethodColumns>[Key] | null }>> {
    if (!requiresShipping || data.shippingMethodId === undefined || data.shippingMethodId === order.shippingMethodId) return {};
    if (data.shippingMethodId === null) return NO_DELIVERY_METHOD;
    const rate = (await listDeliveryRatesForDestination(db, deliveryDestinationOf(data)))
        .find((candidate) => candidate.id === data.shippingMethodId && candidate.kind === "delivery");
    if (!rate) throw new ConflictError("This delivery method isn't offered at the order's address any more. Reload and choose one again.");
    return offeredMethodColumns({ methodId: rate.id, methodName: rate.name, methodDescription: rate.description, deliveryDays: rate.deliveryDays, baseMinor: data.shippingMinor, amountMinor: data.shippingMinor });
}

/** The edit with its phone in E.164; the phone the order has is kept, even from a country the store no longer accepts. */
async function withReadPhone<T extends { customerPhone: string }>(db: Database, input: T, order: { customerPhone: string | null }): Promise<T> {
    return input.customerPhone === order.customerPhone ? input : { ...input, customerPhone: await readTypedPhone(db, input.customerPhone) };
}

export async function previewManualOrderAmendment(
    db: Database,
    orderId: string,
    input: PreviewManualOrderAmendmentInput,
    /** The request's app providers (an app tax provider). */
    options: { appProviders?: AppProviders } = {},
): Promise<ManualOrderAmendmentPreview> {
    const order = await requireAmendableOrder(db, orderId, input.expectedVersion);
    const data = await withReadPhone(db, input, order);
    const amended = withOrderBilling(data, order);
    const prepared = await prepareManualOrderQuote(
        db,
        amended,
        resolveOrderCurrencySnapshot(order),
        await loadRetainedUnitPrices(db, orderId),
        { fixedDeliveryMethodKind: amendmentDeliveryMethodKind(order), presence: order.presence, appProviders: options.appProviders, taxCustomer: await amendmentTaxCustomer(db, orderId, order.customerId), retainedCharges: await retainedCharges(db, order) },
    );
    requireAmendmentAddress(data, prepared);
    resolveStaffBillingAddress(amended, { ships: prepared.requiresShipping, skipValidation: data.skipAddressValidation === true });
    const quoteFingerprint = await buildManualOrderAmendmentQuoteFingerprint(prepared.taxQuote);
    const deliveryChange = prepared.requiresShipping
        ? await deliveryChargeAt(db, order, deliveryDestinationOf(data), prepared.trackedItems)
        : null;
    return {
        ...prepared.quote,
        orderId,
        expectedVersion: data.expectedVersion,
        resultingVersion: data.expectedVersion + 1,
        balanceDueMinor: prepared.quote.totalMinor,
        deliveryChange,
        quoteFingerprint,
    };
}

function amendmentCommitGuard(orderId: string, expectedVersion: number) {
    return sql`EXISTS (
        SELECT 1 FROM ${orders}
        WHERE ${orders.id} = ${orderId}
          AND ${orders.version} = ${expectedVersion}
          AND ${orders.deletedAt} IS NULL
          AND ${orders.archivedAt} IS NULL
          AND ${orders.paymentMethod} = ${PaymentMethod.COD}
          AND ${orders.paymentStatus} = ${PaymentStatus.UNPAID}
          AND ${orders.paidAmountMinor} = 0
          AND ${orders.fulfillmentStatus} = ${FulfillmentStatus.PENDING}
          AND ${orders.status} IN (${OrderStatus.PENDING}, ${OrderStatus.PROCESSING}, ${OrderStatus.CONFIRMED})
          AND ${orders.shipmentClaimId} IS NULL
          AND ${orders.inventoryAction} IN ('reserved', 'none')
          AND EXISTS (
            SELECT 1 FROM ${orderTaxSnapshots}
            WHERE ${orderTaxSnapshots.orderId} = ${orderId}
          )
          AND EXISTS (
            SELECT 1 FROM ${codTracking}
            WHERE ${codTracking.orderId} = ${orderId}
              AND ${codTracking.codStatus} = 'pending'
              AND ${codTracking.collectedAt} IS NULL
              AND COALESCE(${codTracking.collectedAmountMinor}, 0) = 0
          )
          AND NOT ${paymentTakenCondition(sql`${orderId}`)}
          AND NOT ${paymentUnderwayCondition(sql`${orderId}`)}
          AND NOT EXISTS (SELECT 1 FROM ${paymentPlans} WHERE ${paymentPlans.orderId} = ${orderId})
          AND NOT EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.orderId} = ${orderId})
          AND NOT EXISTS (SELECT 1 FROM ${refundAttempts} WHERE ${refundAttempts.orderId} = ${orderId})
          AND NOT EXISTS (SELECT 1 FROM ${orderReturns} WHERE ${orderReturns.orderId} = ${orderId})
          AND NOT EXISTS (SELECT 1 FROM ${orderInvoices} WHERE ${orderInvoices.orderId} = ${orderId})
          AND NOT EXISTS (SELECT 1 FROM ${orderDiscountAllocations} WHERE ${orderDiscountAllocations.orderId} = ${orderId})
          AND NOT EXISTS (
            SELECT 1 FROM ${orderEvents}
            WHERE ${orderEvents.orderId} = ${orderId} AND ${orderEvents.kind} = 'app_discount'
          )
          AND ${nothingHandedOverCondition(orderId)}
    )`;
}

async function resolveManualOrderAmendmentReplay(
    db: Database,
    keyHash: string,
    requestHash: string,
): Promise<ManualOrderAmendmentResult | null> {
    const row = await db.select({
        requestHash: orderAmendments.requestHash,
        responsePayload: orderAmendments.responsePayload,
    }).from(orderAmendments)
        .where(eq(orderAmendments.idempotencyKeyHash, keyHash))
        .get();
    if (!row) return null;
    if (row.requestHash !== requestHash) {
        throw new AppError(422, "idempotency_key_reused", "This amendment request key was already used for different changes. Use a new key.");
    }
    try {
        return JSON.parse(row.responsePayload) as ManualOrderAmendmentResult;
    } catch {
        throw new ServiceUnavailableError(
            "The confirmed amendment response is unavailable. Reload the order before retrying.",
        );
    }
}

export async function confirmManualOrderAmendment(
    db: Database,
    orderId: string,
    input: ConfirmManualOrderAmendmentInput,
    /** Who confirms it: `app:<id>` for an app, the staff member's id otherwise; it scopes the request key. */
    actor: string,
    /** The request's app providers (an app tax provider). */
    options: { appProviders?: AppProviders } = {},
): Promise<ManualOrderAmendmentResult> {
    const actorId = requireAttemptPrincipal(actor);
    const keyHash = await sha256Hex(`${actorId}:${input.requestKey.trim()}`);
    const requestHash = await sha256Hex(stableStringify(
        normalizeAmendmentRequest(orderId, input),
    ));
    const replay = await resolveManualOrderAmendmentReplay(db, keyHash, requestHash);
    if (replay) return replay;

    const order = await requireAmendableOrder(db, orderId, input.expectedVersion);
    const data = await withReadPhone(db, input, order);
    const amended = withOrderBilling(data, order);
    const prepared = await prepareManualOrderQuote(
        db,
        amended,
        resolveOrderCurrencySnapshot(order),
        await loadRetainedUnitPrices(db, orderId),
        { fixedDeliveryMethodKind: amendmentDeliveryMethodKind(order), presence: order.presence, appProviders: options.appProviders, taxCustomer: await amendmentTaxCustomer(db, orderId, order.customerId), retainedCharges: await retainedCharges(db, order) },
    );
    const shippingAddress = requireAmendmentAddress(data, prepared);
    const billing = resolveStaffBillingAddress(amended, {
        ships: prepared.requiresShipping,
        skipValidation: data.skipAddressValidation === true,
    });
    const currentQuoteFingerprint = await buildManualOrderAmendmentQuoteFingerprint(prepared.taxQuote);
    if (currentQuoteFingerprint !== data.quoteFingerprint) {
        throw new ConflictError(
            "Prices or taxes changed after preview. Refresh the quote and review the updated COD total.",
        );
    }
    const deliveryMethod = await amendedDeliveryMethod(db, order, data, prepared.requiresShipping);
    const existingItems = await db.select().from(orderItems)
        .where(eq(orderItems.orderId, orderId));
    const existingTaxSnapshot = await db.select().from(orderTaxSnapshots)
        .where(eq(orderTaxSnapshots.orderId, orderId)).get();
    const existingItemTaxSnapshots = await db.select().from(orderItemTaxSnapshots)
        .where(eq(orderItemTaxSnapshots.orderId, orderId));
    if (!existingTaxSnapshot) throw new ConflictError("The order tax snapshot is unavailable.");
    if (
        existingItemTaxSnapshots.length !== existingItems.length
        || existingItems.some((item) => !existingItemTaxSnapshots.some(
            (snapshot) => snapshot.orderItemId === item.id,
        ))
    ) {
        throw new ConflictError("An order line tax snapshot is unavailable.");
    }

    const existingById = new Map(existingItems.map((item) => [item.id, item]));
    const retainedIds = new Set<string>();
    const preparedItems = prepared.trackedItems.map((item, index) => {
        // The lines as asked for, a kit's line as its items (aligned with the priced lines).
        const requested = prepared.inputItems[index]! as { orderItemId?: string | null };
        const existing = requested.orderItemId
            ? existingById.get(requested.orderItemId)
            : undefined;
        if (requested.orderItemId && (
            !existing
            || existing.productId !== item.productId
            || existing.variantId !== item.variantId
            || retainedIds.has(requested.orderItemId)
        )) {
            throw new ConflictError("An amended line no longer matches the loaded order. Reload and review it.");
        }
        const id = existing?.id ?? `item_${nanoid()}`;
        retainedIds.add(id);
        const lineTax = prepared.taxQuote.lines.find(
            (line) => line.lineId === prepared.allocationLineIds[index],
        );
        if (!lineTax) throw new ValidationError("Authoritative tax quote is missing an amendment line.");
        // Its buyer's names come with its own, from the read that priced it; a kept kit line keeps its kit's title.
        const buyerText = orderLineBuyerText(item, item.words, item.bundle
            ? { title: item.bundle.title, buyerTitle: item.kitBuyerTitle ?? null }
            : { title: "", buyerTitle: readOrderLineBuyerText(existing?.buyerText)?.kit ?? null });
        return { id, item, lineTax, buyerText, retained: Boolean(existing) };
    });

    const pool = (order.inventoryPool as NonNullable<ReservationEntry["pool"]>) ?? "regular";
    const oldEntries = buildInventoryEntries(existingItems, pool);
    const newEntries = buildInventoryEntries(prepared.trackedItems, pool);
    const { positiveEntries, negativeEntries } = computeInventoryDeltas(oldEntries, newEntries, pool);
    const inventoryKey = `order-amendment:v1:${keyHash}`;
    const reservePlan = await prepareStockReservationBatch(
        db,
        toReservationBatchItems(positiveEntries, orderId),
        pool,
        { reservationKey: inventoryKey, salesChannelId: order.salesChannelId },
    );
    if (!reservePlan.success) {
        throw new ValidationError(reservePlan.error ?? "Insufficient stock for this amendment.");
    }
    const releasePlan = await prepareReservedStockReleaseBatch(
        db,
        negativeEntries,
        orderId,
        { releaseKey: inventoryKey, requireExact: true },
    );
    if (!releasePlan.success) {
        // The ledger's reason names internal ids; the merchant reads what to do instead.
        throw new ConflictError(
            "The stock held for this order doesn't match its items, so they can't be changed. Create a new order instead.",
        );
    }

    let customerId = order.customerId;
    let newCustomerId: string | null = null;
    // An order an account owns stays filed under that account; a contact
    // edit only changes the order's own contact snapshot.
    if (!order.accountOwnerCustomerId && (data.customerPhone !== order.customerPhone || !customerId)) {
        const existingCustomer = await db.select({ id: customers.id }).from(customers)
            .where(guestRecordForContact({ phone: data.customerPhone })).get();
        customerId = existingCustomer?.id ?? `cust_${nanoid()}`;
        if (!existingCustomer) newCustomerId = customerId;
    }

    const resultingVersion = data.expectedVersion + 1;
    const totalMinor = prepared.quote.totalMinor;
    const response: ManualOrderAmendmentResult = {
        id: orderId,
        version: resultingVersion,
        totalMinor,
        balanceDueMinor: totalMinor,
        inventoryMutationVariantIds: [...new Set([
            ...positiveEntries.map((entry) => entry.variantId),
            ...negativeEntries.map((entry) => entry.variantId),
        ])],
    };
    const beforeSnapshot = JSON.stringify({
        order,
        items: existingItems,
        tax: existingTaxSnapshot,
        itemTaxes: existingItemTaxSnapshots,
    });
    const afterSnapshot = JSON.stringify({
        order: {
            ...normalizeAmendmentRequest(orderId, data),
            version: resultingVersion,
            currencyCode: prepared.taxQuote.currencyCode,
            currencyDecimalPlaces: prepared.taxQuote.decimalPlaces,
            subtotalAmountMinor: prepared.taxQuote.subtotalMinor,
            shippingAmountMinor: prepared.taxQuote.shippingMinor,
            discountAmountMinor: prepared.taxQuote.discountMinor,
            taxAmountMinor: prepared.taxQuote.taxMinor,
            totalAmountMinor: prepared.taxQuote.totalMinor,
            balanceDueMinor: prepared.taxQuote.totalMinor,
        },
        items: preparedItems.map(({ id, item, lineTax }) => ({ id, ...item, lineTax })),
    });

    const statements: SQLiteBatchItem[] = [
        buildBatchGuard(
            db,
            amendmentCommitGuard(orderId, data.expectedVersion),
            ORDER_AMENDMENT_GUARD_MARKER,
        ),
    ];
    if (newCustomerId) {
        statements.push(insertCustomer(db, {
            id: newCustomerId,
            name: data.customerName,
            email: data.customerEmail,
            phone: data.customerPhone,
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        }));
        // The new record's address book starts with the order's address, as at checkout.
        if (shippingAddress) {
            statements.push(db.insert(customerAddresses).values({
                id: firstCustomerAddressId(newCustomerId),
                customerId: newCustomerId,
                isDefault: true,
                ...customerAddressColumns(shippingAddress),
                createdAt: sql`unixepoch()`,
                updatedAt: sql`unixepoch()`,
            }));
        }
        statements.push(db.insert(customerHistory).values({
            id: `hist_${nanoid()}`,
            customerId: newCustomerId,
            name: data.customerName,
            email: data.customerEmail,
            phone: data.customerPhone,
            changeType: "created",
                actor: "staff",
            createdAt: sql`unixepoch()`,
        }));
    }
    statements.push(
        db.insert(orderAmendments).values({
            id: `oamd_${crypto.randomUUID()}`,
            orderId,
            actorId,
            idempotencyKeyHash: keyHash,
            requestHash,
            expectedVersion: data.expectedVersion,
            resultingVersion,
            beforeSnapshot,
            afterSnapshot,
            responsePayload: JSON.stringify(response),
            createdAt: sql`unixepoch()`,
        }),
        db.update(orders).set({
            customerName: data.customerName,
            customerPhone: data.customerPhone,
            customerEmail: data.customerEmail,
            // The recipient and phone stay the contact's unless they differed before.
            ...orderShippingAddressColumns(
                shippingAddress && { ...shippingAddress, name: order.shippingName, phone: order.shippingPhone },
                { name: data.customerName, phone: data.customerPhone },
            ),
            ...orderBillingAddressColumns(billing, { name: data.customerName, phone: data.customerPhone }),
            requiresShipping: prepared.requiresShipping,
            ...deliveryMethod,
            notes: data.notes,
            currencyCode: prepared.taxQuote.currencyCode,
            currencyDecimalPlaces: prepared.taxQuote.decimalPlaces,
            subtotalAmountMinor: prepared.taxQuote.subtotalMinor,
            shippingAmountMinor: prepared.taxQuote.shippingMinor,
            discountAmountMinor: prepared.taxQuote.discountMinor,
            taxAmountMinor: prepared.taxQuote.taxMinor,
            totalAmountMinor: prepared.taxQuote.totalMinor,
            // The shop totals follow, at the rate the order was placed with.
            ...orderShopAmounts({
                currencyCode: prepared.taxQuote.currencyCode,
                subtotalAmountMinor: prepared.taxQuote.subtotalMinor,
                shippingAmountMinor: prepared.taxQuote.shippingMinor,
                discountAmountMinor: prepared.taxQuote.discountMinor,
                taxAmountMinor: prepared.taxQuote.taxMinor,
                totalAmountMinor: prepared.taxQuote.totalMinor,
            }, order),
            taxLabel: prepared.taxQuote.displayLabel,
            pricesIncludeTax: prepared.taxQuote.pricesIncludeTax,
            paidAmountMinor: 0,
            balanceDueMinor: prepared.taxQuote.totalMinor,
            paymentStatus: PaymentStatus.UNPAID,
            customerId,
            inventoryAction: newEntries.length > 0 ? "reserved" : "none",
            version: resultingVersion,
            updatedAt: sql`unixepoch()`,
        }).where(eq(orders.id, orderId)),
    );

    for (const preparedItem of preparedItems) {
        const itemValues = {
            productId: preparedItem.item.productId,
            variantId: preparedItem.item.variantId,
            quantity: preparedItem.item.quantity,
            productName: preparedItem.item.productName,
            variantLabel: preparedItem.item.variantLabel,
            buyerText: preparedItem.buyerText,
            inventoryTracked: preparedItem.item.inventoryTracked,
            unitPriceMinor: preparedItem.lineTax.unitPriceMinor,
            lineSubtotalMinor: preparedItem.lineTax.grossAmountMinor,
            discountAmountMinor: preparedItem.lineTax.discountMinor,
            taxableAmountMinor: preparedItem.lineTax.taxableAmountMinor,
            taxAmountMinor: preparedItem.lineTax.taxMinor,
        };
        if (preparedItem.retained) {
            statements.push(
                // A kept line keeps the image it was sold with (the snapshot is immutable).
                db.update(orderItems).set(itemValues).where(and(
                    eq(orderItems.id, preparedItem.id),
                    eq(orderItems.orderId, orderId),
                )),
                db.update(orderItemTaxSnapshots).set({
                    ...orderItemTaxSnapshotColumns(prepared.taxQuote, preparedItem.lineTax),
                    createdAt: sql`unixepoch()`,
                }).where(and(
                    eq(orderItemTaxSnapshots.orderItemId, preparedItem.id),
                    eq(orderItemTaxSnapshots.orderId, orderId),
                )),
            );
        } else {
            statements.push(
                db.insert(orderItems).values({
                    id: preparedItem.id,
                    orderId,
                    ...itemValues,
                    productImageMediaId: preparedItem.item.productImageMediaId,
                    fulfillmentType: preparedItem.item.fulfillmentType,
                    soldProperties: preparedItem.item.properties,
                    propertiesPriceMinor: preparedItem.item.propertiesPriceMinor,
                    baseUnitPriceMinor: preparedItem.item.baseUnitPriceMinor,
                    // An added line freezes its SKU's effective warranty, as at checkout.
                    warrantyRevisionId: currentWarrantyRevisionSql(preparedItem.item.variantId),
                    createdAt: sql`unixepoch()`,
                }),
                db.insert(orderItemTaxSnapshots).values({
                    orderItemId: preparedItem.id,
                    orderId,
                    ...orderItemTaxSnapshotColumns(prepared.taxQuote, preparedItem.lineTax),
                    createdAt: sql`unixepoch()`,
                }),
            );
        }
    }
    const removedIds = existingItems
        .filter((item) => !retainedIds.has(item.id))
        .map((item) => item.id);
    if (removedIds.length > 0) {
        // A removed line takes its delivery message with it (sealed to that line, it cannot move):
        // the timeline says so, in the same batch, so staff can write it again on the row's other line.
        const lostMessages = await db.select({ orderItemId: orderLineMessages.orderItemId }).from(orderLineMessages)
            .where(and(eq(orderLineMessages.orderId, orderId), inArray(orderLineMessages.orderItemId, removedIds), isNull(orderLineMessages.removedAt)))
            .all();
        for (const message of lostMessages) {
            statements.push(buildOrderEventInsert(db, {
                id: newOrderEventId(),
                orderId,
                kind: "delivery_message",
                actorId,
                data: { orderItemId: message.orderItemId, change: "removed", hasLink: false, reason: "line_removed" },
            }, sql`1 = 1`) as unknown as SQLiteBatchItem);
        }
        statements.push(db.delete(orderItems).where(and(
            eq(orderItems.orderId, orderId),
            inArray(orderItems.id, removedIds),
        )));
    }
    // A number typed again is read with its country: any doubt was about the one it replaces.
    if (data.customerPhone !== order.customerPhone) statements.push(trustOrderPhones(db, sql`SELECT ${orderId}`) as SQLiteBatchItem);
    const tax = orderTaxSnapshotColumns(prepared.taxQuote);
    statements.push(
        ...changedTaxDocumentStatements(db, { orderId, version: resultingVersion, providerId: tax.providerId, calculationId: tax.providerCalculationId }),
        db.update(orderTaxSnapshots).set({
            ...tax,
            createdAt: sql`unixepoch()`,
        }).where(eq(orderTaxSnapshots.orderId, orderId)),
        // The charges keep their amounts; their tax is the amended order's.
        ...(prepared.taxQuote.charges ?? []).map((charge) => db.update(orderCharges).set({ taxMinor: charge.taxMinor })
            .where(and(eq(orderCharges.orderId, orderId), eq(orderCharges.appId, charge.appId), eq(orderCharges.key, charge.key)))),
        db.update(codTracking).set({ updatedAt: sql`unixepoch()` })
            .where(and(eq(codTracking.orderId, orderId), eq(codTracking.codStatus, "pending"))),
        // A payment page the buyer left open asks for the old total: it closes with the change.
        requestSessionCancelStatement(db, orderId, sql`1 = 1`),
        buildBatchGuard(db, sql`EXISTS (
            SELECT 1 FROM ${orders}
            INNER JOIN ${orderAmendments} ON ${orderAmendments.orderId} = ${orders.id}
            WHERE ${orders.id} = ${orderId}
              AND ${orders.version} = ${resultingVersion}
              AND ${orderAmendments.idempotencyKeyHash} = ${keyHash}
              AND ${orderAmendments.resultingVersion} = ${resultingVersion}
        )`, ORDER_AMENDMENT_GUARD_MARKER),
    );

    try {
        await writeOrderRows(db, orderId, [
            ...statements,
            // The stock last, every SKU of both plans held in one order: another order may add what this one takes out.
            ...holdRows(db, productVariants, [...positiveEntries, ...negativeEntries].map((entry) => entry.variantId)),
            ...reservePlan.statements,
            ...releasePlan.statements,
        ]);
    } catch (error) {
        const raceReplay = await resolveManualOrderAmendmentReplay(db, keyHash, requestHash);
        if (raceReplay) return raceReplay;
        if (
            isBatchGuardError(error, ORDER_AMENDMENT_GUARD_MARKER)
            || isInventoryReservationConflictError(error)
            || isPreparedReservedStockReleaseConflictError(error)
        ) {
            throw await orderWriteConflict(db, orderId, data.expectedVersion, "This order's stock, payment or delivery changed while it was being saved. Reload and review it.");
        }
        throw error;
    }

    await recordOrderEvent(db, {
        orderId,
        kind: "items_edited",
        actorId,
        data: {
            previousTotal: fromMinor(order.totalAmountMinor, order.currencyDecimalPlaces),
            total: fromMinor(totalMinor, order.currencyDecimalPlaces),
            fields: changedOrderDetails(order, {
                customerName: data.customerName,
                customerPhone: data.customerPhone,
                customerEmail: data.customerEmail,
                ...orderShippingAddressColumns(
                    shippingAddress && { ...shippingAddress, name: order.shippingName, phone: order.shippingPhone },
                    { name: data.customerName, phone: data.customerPhone },
                ),
            }),
            ...deliveryTimelineData(order, prepared.taxQuote.shippingMinor, deliveryMethod.shippingMethodName ?? null),
        },
    });
    return response;
}

function buildInventoryEntries(
    items: { variantId: string | null; quantity: number; inventoryTracked?: boolean }[],
    pool: NonNullable<ReservationEntry["pool"]>,
): ReservationEntry[] {
    const merged = new Map<string, number>();
    for (const item of items) {
        if (!item.variantId || item.inventoryTracked === false) continue;
        merged.set(item.variantId, (merged.get(item.variantId) ?? 0) + item.quantity);
    }
    return Array.from(merged.entries()).map(([variantId, quantity]) => ({ variantId, quantity, pool }));
}

function computeInventoryDeltas(
    oldEntries: ReservationEntry[],
    newEntries: ReservationEntry[],
    pool: NonNullable<ReservationEntry["pool"]>,
): { positiveEntries: ReservationEntry[]; negativeEntries: ReservationEntry[] } {
    const deltaMap = new Map<string, number>();
    for (const entry of oldEntries) {
        deltaMap.set(entry.variantId, (deltaMap.get(entry.variantId) ?? 0) - entry.quantity);
    }
    for (const entry of newEntries) {
        deltaMap.set(entry.variantId, (deltaMap.get(entry.variantId) ?? 0) + entry.quantity);
    }

    const positiveEntries: ReservationEntry[] = [];
    const negativeEntries: ReservationEntry[] = [];
    for (const [variantId, delta] of deltaMap) {
        if (delta > 0) {
            positiveEntries.push({ variantId, quantity: delta, pool });
        } else if (delta < 0) {
            negativeEntries.push({ variantId, quantity: Math.abs(delta), pool });
        }
    }

    return { positiveEntries, negativeEntries };
}

function toReservationBatchItems(entries: ReservationEntry[], orderId: string) {
    return entries.map((entry) => ({
        variantId: entry.variantId,
        quantity: entry.quantity,
        orderId,
    }));
}
