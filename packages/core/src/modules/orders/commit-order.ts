// The one order commit: a fully priced order, its customer, its stock and its
// channel's own facts in one guarded batch. The storefront checkout, buyer
// agents and staff/app orders all commit through `commitOrder()`; each keeps
// only its policy (who may order, how the order was priced, its idempotency
// record) and hands the kernel the statements that policy adds.
import { buildBatchGuard, isBatchGuardError, safeBatch, isDatabaseError, type Database } from "@scalius/database/client";
import {
    abandonedCheckouts,
    codTracking,
    customerHistory,
    customers,
    orderItems,
    orderItemTaxSnapshots,
    orders,
    orderTaxSnapshots,
    orderVisits,
} from "@scalius/database/schema";
import type { OrderVisit } from "@scalius/shared/order-visit";
import { eq, sql, type SQL } from "drizzle-orm";
import { isMarketSubfolder } from "@scalius/shared/markets";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";
import type { AppliedAppDiscount } from "@scalius/shared/checkout-app-facts";
import { storedPhone } from "@scalius/shared/customer-auth-policy";
import { orderMoneyChainColumns } from "@scalius/shared/money-chain";
import type { OrderChannel } from "@scalius/shared/order-channel";
import { BUILT_IN_SALES_CHANNEL_IDS } from "@scalius/shared/sales-channels";
import { ConflictError, ServiceUnavailableError, ValidationError } from "../../errors";
import {
    assertBuyerUploadClaims,
    attributeBuyerUploadClaims,
    buyerUploadAttachStatements,
    lineBuyerUploadClaims,
    refuseRacedBuyerUploads,
    type BuyerUploadClaim,
} from "./buyer-upload-claims";
import { readCheckoutAttributes } from "@scalius/shared/plugins/buyer-ui";
import { doubtOrderPhone, insertCustomer, linkedOrderHistory, type VerifiedContact } from "../customers";
import {
    isInventoryReservationConflictError,
    prepareStockReservationBatch,
    type PreparedStockReservationBatch,
    type ReservationVariantState,
} from "../inventory";
import { orderMarketIdSql } from "../markets";
import { buildAppDiscountFactInserts, orderChargeInserts, pricedForMethodInserts } from "../order-kernel";
import { createCODTrackingInsertValues } from "../payments";
import { refreshSoldProducts, soldProductsOf } from "../products";
import {
    orderItemTaxSnapshotRowColumns,
    orderItemTaxSnapshotRowFields,
    orderTaxSnapshotColumns,
    type TaxQuote,
} from "../tax";
import { orderBillingAddressInsertColumns } from "./billing-address";
import { nextOrderNumberSql } from "./number";
import { deferredOrderColumns } from "./payment-terms-columns";
import { orderShippingAddressInsertColumns, orderShippingCountry } from "./shipping-address";
import type { OrderFacts, OrderLine } from "./types";
import { ABANDONED_CHECKOUT_SESSION_ID_PATTERN } from "./validation";
import { insertSelectColumns, jsonRowInteger, jsonRowText } from "../../utils/json-row-set";

type SQLiteBatchItem = BatchItem<"sqlite">;
type ReservationPool = "regular" | "preorder" | "backorder";

/** The alias of an order's JSON line rows in its line inserts. */
const ORDER_LINE = "order_line";

/**
 * The most bytes of line rows one statement binds: well under D1's 2 MB
 * value limit, so 99 lines of the largest buyer inputs take a few statements
 * and an ordinary order one.
 */
const ORDER_LINE_ROWS_MAX_BYTES = 1_000_000;

/** `rows` as JSON arrays of at most `maxBytes` UTF-8 bytes each (a larger row alone). */
function jsonRowSetsWithin(rows: readonly unknown[], maxBytes: number): string[] {
    const encoder = new TextEncoder();
    const sets: string[] = [];
    let current: string[] = [];
    let bytes = 2;
    for (const row of rows) {
        const json = JSON.stringify(row);
        const size = encoder.encode(json).length + 1;
        if (current.length > 0 && bytes + size > maxBytes) {
            sets.push(`[${current.join(",")}]`);
            current = [];
            bytes = 2;
        }
        current.push(json);
        bytes += size;
    }
    if (current.length > 0) sets.push(`[${current.join(",")}]`);
    return sets;
}
const INVENTORY_COMMIT_MAX_CONFLICTS = 3;
const INVENTORY_COMMIT_BASE_BACKOFF_MS = 5;
const ORDER_CUSTOMER_ACCOUNT_INACTIVE = "ORDER_CUSTOMER_ACCOUNT_INACTIVE";
const ORDER_CUSTOMER_RETIRED = "ORDER_CUSTOMER_RETIRED";

/** A fully priced order, as every channel commits it. */
export interface OrderPlan {
    /** The surface that created the order (`orders.channel`; the orders trigger keeps it immutable). */
    channel: OrderChannel;
    /** Where the order came in (facebook, walk_in, ...), normalized: staff's or the app's word, or the buyer's link. */
    channelSource?: string | null;
    /** What the buyer's link said, as `order_visits` keeps it (order-visit.ts): the buyer's own text. */
    visit?: OrderVisit | null;
    /** The channel whose publications the order sold from and whose locations hold its stock (MARKETS-DESIGN D6). */
    salesChannelId: string;
    order: OrderFacts;
    /** Checkout's selected market, protected by the channel's authority fence. */
    marketCountry?: string | null;
    lines: readonly OrderLine[];
    taxQuote: TaxQuote;
    /** App discounts on the lines (checkout functions), recorded as immutable `app_discount` facts. */
    appDiscounts?: readonly AppliedAppDiscount[];
    /** An app priced the order by its payment method: until it is paid, only that method pays it. */
    pricedForMethod?: string | null;
    /** The stable identity of the order's ledger-v2 reservation movements. */
    reservationKey: string;
    /**
     * The abandoned-checkout session the order completes (a storefront
     * checkout's session id, or the snapshot staff created the order from):
     * its row is deleted in the order batch. Any other id deletes nothing.
     */
    abandonedCheckoutId?: string | null;
}

/** The customer record an order is filed under, resolved by its channel's policy. */
export interface OrderCustomer {
    id: string;
    accountOwnerCustomerId: string | null;
    /** No record owns the order's contact yet: the commit creates this guest record, its history logged as created by this actor. */
    createdBy?: Pick<typeof customerHistory.$inferInsert, "actor" | "actorId"> | null;
    /** A signed-out order filed to an account by its verified email or phone (logged on the account). */
    linkedBy?: VerifiedContact | null;
    /** The order copies a phone of the record that may be somebody else's (`phoneUnconfirmed`). */
    phoneInDoubt?: boolean;
    /** The record must still be a live, claimed account when the batch runs (a signed-in buyer). */
    requireLiveAccount?: boolean;
}

/**
 * A channel's part of the batch. Every order takes rows it shares with other
 * orders in one sequence, so that two wait for each other and never both ways:
 * its customer, its own rows, app records, gift cards, then its SKUs in id
 * order, and what `last` holds. The later a row, the shorter strangers wait.
 */
export interface OrderCommitPrelude {
    customer: OrderCustomer;
    /** First: idempotency claims and the channel's fences. */
    before?: readonly SQLiteBatchItem[];
    /** After the order's own rows: facts that reference the order (receipts, discounts, outbox claims). */
    after?: readonly SQLiteBatchItem[];
    /** After the stock: what asks for the counters this order left, and the use of a code every buyer of a campaign shares. */
    last?: readonly SQLiteBatchItem[];
}

export interface OrderCommitChannel {
    /**
     * Resolves the customer and builds the channel's statements. Called again
     * after a retryable conflict (a guest record created concurrently, stock
     * that changed), so whatever it read it reads again.
     */
    prepare(): Promise<OrderCommitPrelude>;
    /** Reservation counters the channel's read batch already holds (the first round only). */
    variantStates?: readonly ReservationVariantState[];
    /** The order cannot hold its stock: the channel's error. */
    stockUnavailable(reservation: PreparedStockReservationBatch): Error;
    /** Whether the channel brought what it prepared up to date after this failure, so that the batch runs again (an app updated meanwhile). */
    refresh?(error: unknown): Promise<boolean>;
    /** The channel's reading of a failed batch (its own guards), before the kernel's own retries. */
    mapError?(error: unknown): Error | null | Promise<Error | null>;
}

/** An app's update is one write: more than a few while one order commits is none to wait for. */
const CHANNEL_REFRESHES_MAX = 3;

export interface OrderCommitResult {
    orderId: string;
    customerId: string | null;
    accountOwnerCustomerId: string | null;
    /** The order already existed (an earlier, uncertain batch committed it): this call wrote nothing. */
    alreadyCommitted: boolean;
    /** Reserved variants whose buyer availability band changed in this commit. */
    availabilityTransitionVariantIds: string[];
}

/**
 * Commits a fully priced order in one batch: the channel's claims, the
 * customer, the order, its lines, tax snapshots, cash-on-delivery state and app
 * discount facts, the channel's own facts, and near the end the stock
 * reservation (ledger v2, fresh: a new order id holds none): the other buyers
 * of its SKUs wait only from there to the commit. Any failure rolls back all of
 * it. A batch that fails after committing (a lost response) resolves to the
 * committed order; a concurrent guest record is retried, and so are units that
 * were sold meanwhile: read again, they are there or the order is refused.
 */
export async function commitOrder(
    db: Database,
    plan: OrderPlan,
    channel: OrderCommitChannel,
): Promise<OrderCommitResult> {
    let variantStates = channel.variantStates;
    // The buyer's files the order names: checked once (one read, only when
    // there are any), attached in the batch behind a guard.
    const uploadClaims = orderUploadClaims(plan);
    await assertBuyerUploadClaims(db, uploadClaims);
    let customerRaceRetried = false;
    let customerRetiredRetried = false;
    let inventoryConflicts = 0;
    let refreshes = 0;

    while (true) {
        const [preludeResult, reservationResult] = await Promise.allSettled([
            channel.prepare(),
            prepareOrderReservation(db, plan, variantStates),
        ]);
        variantStates = undefined;
        // Stock is reported first: a buyer fixes the cart before anything else.
        if (reservationResult.status === "rejected") throw reservationResult.reason;
        const reservation = reservationResult.value;
        if (!reservation.success) throw channel.stockUnavailable(reservation);
        if (preludeResult.status === "rejected") throw preludeResult.reason;
        const prelude = preludeResult.value;

        const facts: SQLiteBatchItem[] = [
            ...(prelude.before ?? []),
            ...orderRowStatements(db, plan, prelude.customer),
            ...buyerUploadAttachStatements(db, plan.order.id, uploadClaims),
            ...abandonedCheckoutStatements(db, plan),
            ...(prelude.after ?? []),
        ];
        const statements: SQLiteBatchItem[] = [...facts, ...reservation.statements, ...(prelude.last ?? [])];
        let results: readonly unknown[];
        try {
            results = await safeBatch(db, statements) as readonly unknown[];
        } catch (error) {
            const committed = await loadCommittedOrder(db, plan.order.id).catch(() => undefined);
            if (committed) {
                return {
                    orderId: committed.id,
                    customerId: committed.customerId,
                    accountOwnerCustomerId: committed.accountOwnerCustomerId,
                    alreadyCommitted: true,
                    availabilityTransitionVariantIds: [],
                };
            }
            // An upload another order took, or the sweep removed, since the check.
            await refuseRacedBuyerUploads(db, error, uploadClaims);
            if (refreshes < CHANNEL_REFRESHES_MAX && await channel.refresh?.(error)) {
                refreshes += 1;
                continue;
            }
            const mapped = await channel.mapError?.(error);
            if (mapped) throw mapped;
            if (isBatchGuardError(error, ORDER_CUSTOMER_ACCOUNT_INACTIVE)) {
                throw new ValidationError("Customer account is no longer active. Please sign in again.");
            }
            // The record the order was filed under was trashed or erased since the read: resolve
            // the customer again (a guest order gets a fresh guest record), once.
            if (isBatchGuardError(error, ORDER_CUSTOMER_RETIRED)) {
                if (customerRetiredRetried) {
                    throw new ConflictError("The customer record changed while the order was being placed. Please try again.");
                }
                customerRetiredRetried = true;
                continue;
            }
            if (!customerRaceRetried && prelude.customer.createdBy && isCustomerContactConstraintError(error)) {
                customerRaceRetried = true;
                continue;
            }
            if (isInventoryReservationConflictError(error)) {
                inventoryConflicts += 1;
                if (inventoryConflicts < INVENTORY_COMMIT_MAX_CONFLICTS) {
                    await new Promise((resolve) => setTimeout(
                        resolve,
                        INVENTORY_COMMIT_BASE_BACKOFF_MS * Math.pow(2, inventoryConflicts - 1),
                    ));
                    continue;
                }
                throw new ServiceUnavailableError("Inventory is changing quickly. Please retry checkout.");
            }
            throw error;
        }

        const reserved = results.slice(facts.length, facts.length + reservation.statements.length);
        const sold = soldProductsOf(reserved);
        if (sold.length > 0) {
            // The order stands whatever happens here: what is left noted, the projection drain works out.
            await refreshSoldProducts(db, sold).catch((error: unknown) => console.error("[orders/commit] A sold product's card waits for the drain:", error));
        }
        return {
            orderId: plan.order.id,
            customerId: prelude.customer.id,
            accountOwnerCustomerId: prelude.customer.accountOwnerCustomerId,
            alreadyCommitted: false,
            availabilityTransitionVariantIds: reservation.availabilityTransitions(reserved),
        };
    }
}

/** The `file` answers of the order's lines and of its file checkout attributes. */
function orderUploadClaims(plan: OrderPlan): BuyerUploadClaim[] {
    const attributeKeys = plan.order.attributeUploadKeys ?? [];
    return [
        ...lineBuyerUploadClaims(plan.lines),
        ...(attributeKeys.length > 0
            ? attributeBuyerUploadClaims(readCheckoutAttributes(plan.order.attributes), new Set(attributeKeys))
            : []),
    ];
}

/**
 * The abandoned checkout the order completes ends with it: deleted in the same
 * batch, so no recovery list shows a checkout that became an order. Only a
 * checkout session id names one (an archived hosted-payment order's row is
 * keyed by its order id and is never deleted here).
 */
function abandonedCheckoutStatements(db: Database, plan: OrderPlan): SQLiteBatchItem[] {
    const checkoutId = plan.abandonedCheckoutId?.trim();
    if (!checkoutId || !ABANDONED_CHECKOUT_SESSION_ID_PATTERN.test(checkoutId)) return [];
    return [db.delete(abandonedCheckouts).where(eq(abandonedCheckouts.checkoutId, checkoutId))];
}

/** The tracked lines an order reserves: none unless it holds stock from commit. */
function reservedLines(plan: OrderPlan): OrderLine[] {
    if (plan.order.inventoryAction !== "reserved") return [];
    return plan.lines.filter((line) => line.variantId !== null && line.inventoryTracked !== false);
}

function prepareOrderReservation(
    db: Database,
    plan: OrderPlan,
    variantStates: readonly ReservationVariantState[] | undefined,
): Promise<PreparedStockReservationBatch> {
    return prepareStockReservationBatch(
        db,
        reservedLines(plan).map((line) => ({ variantId: line.variantId, quantity: line.quantity, orderId: plan.order.id })),
        plan.order.inventoryPool as ReservationPool,
        {
            reservationKey: plan.reservationKey,
            // The order is new: its id holds no reservation yet (an earlier
            // batch for it committed or rolled back as a whole).
            freshOrderIds: new Set([plan.order.id]),
            variantStates,
            cardsLater: true,
            // Units at the locations the order's channel sells from (MARKETS-DESIGN D6).
            salesChannelId: plan.salesChannelId,
        },
    );
}

async function loadCommittedOrder(db: Database, orderId: string) {
    return db
        .select({
            id: orders.id,
            customerId: orders.customerId,
            accountOwnerCustomerId: orders.accountOwnerCustomerId,
        })
        .from(orders)
        .where(eq(orders.id, orderId))
        .get();
}

/** Two orders raced to create the same phone's (or phoneless email's) guest record. */
function isCustomerContactConstraintError(error: unknown): boolean {
    // SQLite engines name the phone index by its column, which both phone indexes share.
    return isDatabaseError(error, "unique", ["customers_guest_phone_unique", "customers_guest_email_unique", "customers.phone"]);
}

/**
 * The line's warranty as bought: the current revision of its SKU's effective
 * policy, read in the commit batch itself (no round trip) so the line freezes
 * whatever is current at commit (design §5.1). A SKU in `policy` mode uses its
 * own policy, `none` has no warranty and `inherit` uses its product's. An
 * archived effective policy is NULL: an archived own policy never falls back
 * to the product's. The SKU row binds one value (its id); its policy column
 * is set exactly in `policy` mode (CHECK), so COALESCE picks the effective
 * one. A gift card freezes none, whatever a row saved before gift cards
 * cleared their policy still names. An expanded bundle's lines are its
 * components, so each freezes its component SKU's warranty; a line an order
 * amendment adds freezes the same way. The tables carry their own aliases, so the subquery reads the same in
 * a multi-row insert and as a field of any select (whose own table renders
 * its columns unqualified). The warranty is not price-relevant, so it is
 * outside any authority fence.
 */
export function currentWarrantyRevisionSql(variantId: string | SQL) {
    return sql<string | null>`(
        SELECT warranty_policy.current_revision_id
        FROM product_variants AS warranty_sku
        JOIN products AS warranty_product ON warranty_product.id = warranty_sku.product_id
        JOIN warranty_policies AS warranty_policy
          ON warranty_policy.id = COALESCE(warranty_sku.warranty_policy_id, warranty_product.warranty_policy_id)
        WHERE warranty_sku.id = ${variantId}
          AND warranty_sku.warranty_mode <> 'none'
          AND warranty_product.is_gift_card = 0
          AND warranty_policy.archived_at IS NULL
    )`;
}

/** A built-in channel id is a constant: an SQL literal binds nothing (the order insert binds close to D1's 100). */
function salesChannelIdValue(salesChannelId: string) {
    return (BUILT_IN_SALES_CHANNEL_IDS as readonly string[]).includes(salesChannelId)
        ? sql.raw(`'${salesChannelId}'`)
        : salesChannelId;
}

function customerStatements(db: Database, od: OrderFacts, customer: OrderCustomer): SQLiteBatchItem[] {
    const writes: SQLiteBatchItem[] = [];
    if (!customer.createdBy) {
        // First, so that what is asked of the record next stays true: a reset, an erasure or another order of it waits.
        // Only when it last changed (the list's order): the order's contact never rewrites the customer,
        // and its count and spend are the database's own (`customer_order_stats`).
        writes.push(db.update(customers).set({
            updatedAt: sql`unixepoch()`,
        }).where(eq(customers.id, customer.id)));
    }
    if (customer.requireLiveAccount) {
        writes.push(buildBatchGuard(db, sql`EXISTS (
            SELECT 1 FROM ${customers}
            WHERE ${customers.id} = ${customer.id}
              AND ${customers.deletedAt} IS NULL
              AND ${customers.accountClaimedAt} IS NOT NULL
        )`, ORDER_CUSTOMER_ACCOUNT_INACTIVE) as SQLiteBatchItem);
    }
    if (customer.createdBy) {
        writes.push(insertCustomer(db, {
            id: customer.id,
            name: od.customerName,
            email: od.customerEmail,
            phone: storedPhone(od.customerPhone),
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        }));
        writes.push(db.insert(customerHistory).values({
            id: "hist_" + nanoid(),
            customerId: customer.id,
            name: od.customerName,
            email: od.customerEmail,
            phone: storedPhone(od.customerPhone),
            changeType: "created",
            ...customer.createdBy,
            createdAt: sql`unixepoch()`,
        }));
        return writes;
    }
    // An existing record must still be live and not erased when the batch runs: an order never
    // lands on a trashed or erased record (an erased one keeps no personal data).
    writes.push(buildBatchGuard(db, sql`EXISTS (
        SELECT 1 FROM ${customers}
        WHERE ${customers.id} = ${customer.id}
          AND ${customers.deletedAt} IS NULL
          AND ${customers.erasedAt} IS NULL
    )`, ORDER_CUSTOMER_RETIRED) as SQLiteBatchItem);
    if (customer.linkedBy && customer.accountOwnerCustomerId) {
        writes.push(linkedOrderHistory(db, {
            accountId: customer.accountOwnerCustomerId,
            orderId: od.id,
            via: customer.linkedBy,
        }) as SQLiteBatchItem);
    }
    return writes;
}

/** The order's own rows: its customer, the order, COD state, lines, tax snapshots and app discount facts. */
function orderRowStatements(db: Database, plan: OrderPlan, customer: OrderCustomer): SQLiteBatchItem[] {
    const od = plan.order;
    const writes = customerStatements(db, od, customer);

    writes.push(db.insert(orders).values({
        orderNumber: nextOrderNumberSql(db),
        id: od.id,
        customerName: od.customerName,
        customerPhone: storedPhone(od.customerPhone),
        customerEmail: od.customerEmail,
        customerWhatsapp: od.customerWhatsapp ?? null,
        // The address snapshot (a guest record's first one also seeds its
        // address book: trigger orders_seed_customer_address).
        ...orderShippingAddressInsertColumns(od),
        // The billing snapshot; "same as shipping" is an SQL literal, so a
        // shipped order binds nothing more than it did before 0119.
        ...orderBillingAddressInsertColumns(od),
        notes: od.notes,
        attributes: od.attributes ?? "{}",
        // A checked subfolder (`bn`, `en-in`) as an SQL literal: an order without one binds nothing more.
        ...(isMarketSubfolder(od.presence) ? { presence: sql.raw(`'${od.presence}'`) } : {}),
        currencyCode: od.currencyCode,
        currencyDecimalPlaces: od.currencyDecimalPlaces,
        subtotalAmountMinor: od.subtotalAmountMinor,
        shippingAmountMinor: od.shippingAmountMinor,
        shippingMethodId: od.shippingMethodId,
        shippingMethodName: od.shippingMethodName,
        shippingMethodDescription: od.shippingMethodDescription,
        shippingMethodBaseAmountMinor: od.shippingMethodBaseAmountMinor,
        shippingFeeWaived: od.shippingFeeWaived,
        ...(od.shippingRate ? { shippingRate: od.shippingRate } : {}),
        // A payload without the fulfilment facts ships; the orders trigger re-checks the address.
        requiresShipping: od.requiresShipping ?? true,
        shippingMethodKind: od.shippingMethodKind ?? null,
        pickupAddress: od.pickupAddress ?? null,
        pickupHours: od.pickupHours ?? null,
        discountAmountMinor: od.discountAmountMinor,
        taxAmountMinor: od.taxAmountMinor,
        totalAmountMinor: od.totalAmountMinor,
        // The money chain, in this same insert: a same-currency order has rate
        // 1 and shop amounts equal to its own; an order in a market's currency
        // keeps its locked rate and its exact shop amounts (MARKETS-DESIGN D3).
        ...orderMoneyChainColumns(od, od.fx ? {
            shopCurrency: od.fx.shopCurrency,
            fxRate: od.fx.fxRate,
            fxSource: od.fx.fxSource,
            fxAsOf: od.fx.fxAsOf === null ? null : new Date(od.fx.fxAsOf * 1_000),
            fxLockedUntil: od.fx.fxLockedUntil === null ? null : new Date(od.fx.fxLockedUntil * 1_000),
        } : undefined),
        taxLabel: od.taxLabel,
        pricesIncludeTax: od.pricesIncludeTax,
        status: od.status,
        paymentMethod: od.paymentMethod,
        paymentKind: od.paymentKind ?? null,
        paymentStatus: od.paymentStatus,
        paidAmountMinor: od.paidAmountMinor,
        balanceDueMinor: od.balanceDueMinor,
        // A deferred order's terms and due date, as SQL literals (a checked
        // whole number of days): every other order binds nothing more.
        ...deferredOrderColumns(od.paymentTermsDays),
        fulfillmentStatus: od.fulfillmentStatus,
        inventoryPool: od.inventoryPool,
        inventoryAction: od.inventoryAction,
        // A point-of-sale sale's counter; every other order binds nothing more (the default location).
        ...(od.fulfillmentLocationId ? { fulfillmentLocationId: od.fulfillmentLocationId } : {}),
        customerId: customer.id,
        accountOwnerCustomerId: customer.accountOwnerCustomerId,
        // Set once here; the orders trigger keeps it immutable.
        channel: plan.channel,
        channelSource: plan.channelSource ?? null,
        salesChannelId: salesChannelIdValue(plan.salesChannelId),
        // Checkout retains its selected market through transforms; other channels
        // derive it from their final shipping/billing facts. The channel's fence
        // protects the active market lookup inside this insert.
        marketId: orderMarketIdSql(plan.marketCountry !== undefined ? plan.marketCountry : orderShippingCountry(od) ?? (
            plan.taxQuote.jurisdiction?.addressSource === "billing" ? od.billingCountryCode ?? null : null
        )),
        createdAt: sql`unixepoch()`,
        updatedAt: sql`unixepoch()`,
    }));
    if (customer.phoneInDoubt) writes.push(doubtOrderPhone(db, od.id) as SQLiteBatchItem);
    // One row, only for an order whose link said something.
    if (plan.visit) writes.push(db.insert(orderVisits).values({ orderId: od.id, visit: JSON.stringify(plan.visit) }) as SQLiteBatchItem);

    // A COD order and its collection lifecycle are one durable fact.
    if (od.paymentMethod === "cod") {
        writes.push(db.insert(codTracking).values(createCODTrackingInsertValues(od.id)));
    }

    if (plan.lines.length > 0) {
        // Every line and its tax snapshot in one statement each, over the
        // same JSON line rows (one bound value): the commit's statements do
        // not grow with its lines. Constant columns are SQL literals; the
        // ledger alone moves fulfilled_quantity afterwards.
        const lineRows = plan.lines.map((line) => {
            const taxLine = plan.taxQuote.lines.find((candidate) => candidate.lineId === line.taxAllocationLineId);
            if (!taxLine) {
                throw new ValidationError("Committed tax allocation is missing an order line.");
            }
            return {
                id: line.id,
                p: line.productId,
                v: line.variantId,
                m: line.productImageMediaId,
                q: line.quantity,
                pn: line.productName,
                vl: line.variantLabel,
                bt: line.buyerText ?? null,
                t: line.variantId !== null && line.inventoryTracked !== false ? 1 : 0,
                u: line.unitPriceMinor,
                s: line.lineSubtotalMinor,
                d: line.discountAmountMinor,
                ta: line.taxableAmountMinor,
                tx: line.taxAmountMinor,
                f: line.fulfillmentType ?? "ship",
                pr: line.properties ?? null,
                pp: line.propertiesPriceMinor ?? 0,
                b: line.baseUnitPriceMinor ?? line.unitPriceMinor - (line.propertiesPriceMinor ?? 0),
                ...orderItemTaxSnapshotRowFields(taxLine),
            };
        });
        const field = (key: string) => jsonRowText(ORDER_LINE, key);
        const count = (key: string) => jsonRowInteger(ORDER_LINE, key);
        for (const rows of jsonRowSetsWithin(lineRows, ORDER_LINE_ROWS_MAX_BYTES)) {
            const source = sql`FROM json_each(${rows}) AS ${sql.raw(ORDER_LINE)} ORDER BY CAST(${sql.raw(ORDER_LINE)}.key AS INTEGER)`;
            writes.push(db.insert(orderItems).select(sql`SELECT ${insertSelectColumns(orderItems, {
                id: field("id"),
                orderId: sql`${od.id}`,
                productId: field("p"),
                variantId: field("v"),
                productImageMediaId: field("m"),
                quantity: count("q"),
                productName: field("pn"),
                variantLabel: field("vl"),
                buyerText: field("bt"),
                inventoryTracked: count("t"),
                unitPriceMinor: count("u"),
                lineSubtotalMinor: count("s"),
                discountAmountMinor: count("d"),
                taxableAmountMinor: count("ta"),
                taxAmountMinor: count("tx"),
                fulfilledQuantity: sql`0`,
                fulfillmentType: field("f"),
                properties: field("pr"),
                propertiesPriceMinor: count("pp"),
                baseUnitPriceMinor: count("b"),
                warrantyRevisionId: currentWarrantyRevisionSql(field("v")),
                // The order's own time, not this statement's: the clock may tick between them, and apps read a later time as a line added later.
                createdAt: sql`(SELECT placed.created_at FROM orders AS placed WHERE placed.id = ${od.id})`,
            })} ${source}`));
            writes.push(db.insert(orderItemTaxSnapshots).select(sql`SELECT ${insertSelectColumns(orderItemTaxSnapshots, {
                orderItemId: field("id"),
                orderId: sql`${od.id}`,
                ...orderItemTaxSnapshotRowColumns(plan.taxQuote, ORDER_LINE),
                createdAt: sql`unixepoch()`,
            })} ${source}`));
        }
    }

    writes.push(db.insert(orderTaxSnapshots).values({
        orderId: od.id,
        ...orderTaxSnapshotColumns(plan.taxQuote),
        createdAt: sql`unixepoch()`,
    }));

    // The apps' charges the total holds, and the method that priced it: nothing for an order without either.
    writes.push(
        ...orderChargeInserts(db, od.id, plan.taxQuote.charges) as SQLiteBatchItem[],
        ...pricedForMethodInserts(db, od.id, plan.pricedForMethod) as SQLiteBatchItem[],
    );

    // App discounts (checkout functions) on top of the platform's: the line
    // discount = platform part + app part, the app part as `app_discount` facts.
    if (plan.appDiscounts && plan.appDiscounts.length > 0) {
        writes.push(...buildAppDiscountFactInserts(db, {
            orderId: od.id,
            currencyCode: od.currencyCode,
            discounts: plan.appDiscounts,
            orderItemIdByLineId: new Map(plan.lines.map((line) => [line.taxAllocationLineId, line.id])),
        }) as SQLiteBatchItem[]);
    }

    return writes;
}
