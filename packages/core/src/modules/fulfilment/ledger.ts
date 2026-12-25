// The fulfilment ledger (Wave A §2.2): the one writer of order_fulfillments
// and order_fulfillment_lines. Every real action that hands units over —
// an own-rider parcel, a courier booking, a pickup at the counter, a
// performed service, and (Wave B) a digital delivery — inserts one
// fulfilment with its lines; `order_items.fulfilled_quantity` is a trigger
// projection of the active lines and is never written here. A fulfilment is
// only ever voided (active → voided), which the triggers subtract again.
import { buildBatchGuard, chunkRowsForD1, isBatchGuardError, safeBatch, isDatabaseError, type Database } from "@scalius/database/client";
import {
    deliveryShipments,
    orderFulfillmentLines,
    orderFulfillments,
    orderItems,
    orders,
    FulfillmentStatus,
    OrderStatus,
    PaymentMethod,
    ShipmentStatus,
} from "@scalius/database/schema";
import type { BatchItem } from "drizzle-orm/batch";
import { and, asc, desc, eq, ne, notInArray, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { isFulfillmentType, type FulfillmentType } from "@scalius/shared/fulfilment";
import { AppError, ConflictError, NotFoundError, OrderRevisionConflictError, ValidationError } from "@scalius/core/errors";
import {
    isCODCollectionConflictError,
    prepareCODCollection,
    resolveOrderCurrencySnapshot,
    onCashOnDeliveryIncrementMinor,
    validateCODCollectionDetails,
} from "../payments";
import {
  assertNoActivePaymentSessionAttempt,
  assertNoRefundLocksOrder,
  assertNoActiveShipmentClaim,
  noActivePaymentSessionAttemptForOrderIdCondition,
  noRefundLocksOrderForIdCondition,
  noActiveShipmentClaimCondition,
  requeueShipmentClaimParkedPaymentEvents,
  shipmentClaimShipmentStatusSql,
  orderWriteConflict,
} from "../order-kernel";
import {
  applyOrderStatusChange,
  assertOrderNotOnHold,
  noOpenOrderHoldCondition,
  fulfilmentVoidBlockedReason,
  orderMoneyRefusal,
  type StatusUpdateResult,
} from "../orders";
import {
  assertOrderStockCoverable,
  defaultInventoryLocationIdSql,
  isOrderInventoryConflictError,
  prepareHandOverStock,
  prepareTakenBackStock,
  type OpenOrderStock,
} from "../inventory";
import { type BookedParcel, shipmentMove, shipmentMoveSources } from "../delivery";
import { isSettledShipment } from "@scalius/shared/shipment-state";

type Statement = BatchItem<"sqlite">;

/** Bound values per fulfilment line row (id, fulfilment, order, line, quantity); created_at is SQL. */
export const FULFILMENT_LINE_INSERT_PARAMETERS_PER_ROW = 5;
const FULFILMENT_CLAIM_GUARD = "order_fulfilment_conflict";
const ORDER_CHANGED_MESSAGE = "This order changed. Reload to see the latest.";
const PARCEL_SETTLED_GUARD = "order_fulfilment_parcel_settled";

export type ManualFulfilmentKind = "ship" | "pickup" | "service";

export interface FulfilmentLineInput {
    itemId: string;
    quantity: number;
}

export interface FulfilmentLineRecord {
    orderItemId: string;
    quantity: number;
}

interface LedgerItemRow {
    id: string;
    quantity: number;
    fulfilledQuantity: number;
    fulfillmentType: string;
}

// ─────────────────────────────────────────
// Pure policy
// ─────────────────────────────────────────

function lineType(item: Pick<LedgerItemRow, "fulfillmentType">): FulfillmentType {
    return isFulfillmentType(item.fulfillmentType) ? item.fulfillmentType : "ship";
}

/**
 * `orders.fulfillment_status`, the one definition every writer uses: a
 * projection of the committed ledger (nothing handed over → pending,
 * everything → complete, otherwise partial), never a transition. It is
 * evaluated at the atomic write, so handovers that already committed count;
 * a claim before its ledger writes supplies their net quantity, writes after
 * the ledger use zero. Ledger bounds keep the quantity between zero and the
 * ordered quantity. A writer that reports the status reads it back from its
 * own update (`returning`).
 */
export function orderFulfilmentStatusSql(orderId: string, quantityDelta = 0): SQL<string> {
    return sql<string>`(SELECT CASE
        WHEN coalesce(sum(${orderItems.fulfilledQuantity}), 0) + ${quantityDelta} <= 0 THEN 'pending'
        WHEN coalesce(sum(${orderItems.fulfilledQuantity}), 0) + ${quantityDelta} >= coalesce(sum(${orderItems.quantity}), 0) THEN 'complete'
        ELSE 'partial' END
        FROM ${orderItems} WHERE ${orderItems.orderId} = ${orderId})`;
}

/** Every line of a type is handed over (auto lines never block `delivered`). */
function allHandedOver(
    items: ReadonlyArray<LedgerItemRow>,
    fulfilled: ReadonlyMap<string, number>,
    types: ReadonlyArray<FulfillmentType>,
): boolean {
    return items
        .filter((item) => types.includes(lineType(item)))
        .every((item) => (fulfilled.get(item.id) ?? item.fulfilledQuantity) >= item.quantity);
}

/** Nothing of the order is left to hand over by hand, seen from `kind`: a parcel closes the ship lines, a pickup or service an order that ships nothing. */
function completesHandOver(kind: FulfillmentType, items: ReadonlyArray<LedgerItemRow>, fulfilled: ReadonlyMap<string, number>): boolean {
    if (kind === "ship") return allHandedOver(items, fulfilled, ["ship"]);
    return !items.some((item) => lineType(item) === "ship") && allHandedOver(items, fulfilled, ["pickup", "service"]);
}

/** A confirmed pickup or service order fully handed over is delivered once its money is settled: whether it still waits for it. */
async function waitsForMoney(
    db: Database,
    order: Awaited<ReturnType<typeof readOrderForFulfilment>>,
    kind: FulfillmentType,
    complete: boolean,
): Promise<boolean> {
    return complete && kind !== "ship" && order.status === OrderStatus.CONFIRMED
        && await orderMoneyRefusal(db, order.id, order, OrderStatus.DELIVERED) !== null;
}

const KIND_WORDING: Record<ManualFulfilmentKind, { verb: string; noun: string }> = {
    ship: { verb: "send", noun: "sent" },
    pickup: { verb: "hand over", noun: "picked up" },
    service: { verb: "mark done", noun: "done" },
};

/**
 * The lines one action hands over: explicit `{ itemId, quantity }` pairs
 * (part of a line is fine), or every unit of that kind not handed over yet.
 */
export function resolveFulfilmentLines(
    items: ReadonlyArray<Pick<LedgerItemRow, "id" | "quantity" | "fulfilledQuantity" | "fulfillmentType">>,
    kind: FulfillmentType,
    requested: readonly FulfilmentLineInput[] | undefined,
): FulfilmentLineRecord[] {
    const ofKind = items.filter((item) => lineType(item) === kind);
    const remaining = new Map(ofKind.map((item) => [item.id, item.quantity - item.fulfilledQuantity]));
    const lines: FulfilmentLineRecord[] = requested
        ? requested.map((line) => ({ orderItemId: line.itemId, quantity: line.quantity }))
        : ofKind
            .map((item) => ({ orderItemId: item.id, quantity: remaining.get(item.id) ?? 0 }))
            .filter((line) => line.quantity > 0);
    const wording = KIND_WORDING[kind as ManualFulfilmentKind] ?? { verb: "hand over", noun: "handed over" };
    if (lines.length === 0) {
        throw new ValidationError(requested
            ? "Choose at least one item."
            : `Everything in this order has already been ${wording.noun}.`);
    }
    if (new Set(lines.map((line) => line.orderItemId)).size !== lines.length) {
        throw new ValidationError("Each item can appear only once.");
    }
    for (const line of lines) {
        const left = remaining.get(line.orderItemId);
        if (left === undefined) {
            throw new ValidationError(items.some((item) => item.id === line.orderItemId)
                ? `That item isn't one to ${wording.verb}. Reload and try again.`
                : "An item is not part of the order. Reload and try again.");
        }
        if (!Number.isInteger(line.quantity) || line.quantity < 1) {
            throw new ValidationError("Choose at least 1 of each selected item.");
        }
        if (line.quantity > left) {
            throw new ConflictError(left === 0
                ? `Some of these items were already ${wording.noun}. Reload to see the latest.`
                : `Only ${left} of that item ${left === 1 ? "is" : "are"} left.`);
        }
    }
    return lines;
}

// ─────────────────────────────────────────
// Statements
// ─────────────────────────────────────────

function createFulfilmentId(): string {
    return `ful_${nanoid(16)}`;
}

/** The fulfilment row plus its lines, ⌈lines / 19⌉ line statements. */
export function buildFulfilmentInsertStatements(
    db: Database,
    input: {
        fulfillmentId: string;
        orderId: string;
        kind: FulfillmentType;
        requestKey: string;
        actor: { type: "admin" | "system"; id: string | null };
        shipmentId?: string | null;
        cashCollectedMinor?: number | null;
        lines: readonly FulfilmentLineRecord[];
    },
): Statement[] {
    const statements: Statement[] = [
        db.insert(orderFulfillments).values({
            id: input.fulfillmentId,
            orderId: input.orderId,
            kind: input.kind,
            status: "active",
            shipmentId: input.shipmentId ?? null,
            requestKey: input.requestKey,
            actorType: input.actor.type,
            actorId: input.actor.id,
            cashCollectedMinor: input.cashCollectedMinor ?? null,
            createdAt: sql`unixepoch()`,
            // Physical units leave from the order's location (the default
            // when it names none), read in the same statement.
            locationId: input.kind === "ship" || input.kind === "pickup"
                ? sql`COALESCE((
                    SELECT ${orders.fulfillmentLocationId} FROM ${orders} WHERE ${orders.id} = ${input.orderId}
                ), ${defaultInventoryLocationIdSql()})`
                : null,
        }) as Statement,
    ];
    const rows = input.lines.map((line) => ({
        id: `fln_${nanoid(16)}`,
        fulfillmentId: input.fulfillmentId,
        orderId: input.orderId,
        orderItemId: line.orderItemId,
        quantity: line.quantity,
        createdAt: sql`unixepoch()`,
    }));
    for (const chunk of chunkRowsForD1(rows, FULFILMENT_LINE_INSERT_PARAMETERS_PER_ROW)) {
        statements.push(db.insert(orderFulfillmentLines).values(chunk) as Statement);
    }
    return statements;
}

// ─────────────────────────────────────────
// Reads
// ─────────────────────────────────────────

async function selectLedgerItems(db: Database, orderId: string): Promise<LedgerItemRow[]> {
    return db.select({
        id: orderItems.id,
        quantity: orderItems.quantity,
        fulfilledQuantity: orderItems.fulfilledQuantity,
        fulfillmentType: orderItems.fulfillmentType,
    }).from(orderItems)
        .where(eq(orderItems.orderId, orderId))
        .orderBy(asc(orderItems.createdAt), asc(orderItems.id))
        .all();
}

/** Every unit of this kind an order has left to hand over, as lines. */
export async function readLinesToHandOver(db: Database, orderId: string, kind: ManualFulfilmentKind): Promise<Array<{ orderItemId: string; quantity: number }>> {
    return resolveFulfilmentLines(await selectLedgerItems(db, orderId), kind, undefined);
}

async function findFulfilmentByRequestKey(db: Database, orderId: string, requestKey: string) {
    const row = await db.select({
        id: orderFulfillments.id,
        kind: orderFulfillments.kind,
        shipmentId: orderFulfillments.shipmentId,
        cashCollectedMinor: orderFulfillments.cashCollectedMinor,
    }).from(orderFulfillments).where(and(
        eq(orderFulfillments.orderId, orderId),
        eq(orderFulfillments.requestKey, requestKey),
    )).get();
    if (!row) return null;
    const lines = await db.select({
        orderItemId: orderFulfillmentLines.orderItemId,
        quantity: orderFulfillmentLines.quantity,
    }).from(orderFulfillmentLines).where(eq(orderFulfillmentLines.fulfillmentId, row.id)).all();
    return { ...row, lines };
}

/** The ledger's bounds refused the write: its triggers, or the request key or shipment another fulfilment holds. */
function isLedgerBoundsError(error: unknown): boolean {
    return isDatabaseError(error, "check", [
        "fulfilment exceeds the unfulfilled line quantity",
        "fulfilment line must match an active fulfilment of the same order and type",
    ]) || isDatabaseError(error, "unique", [...FULFILMENT_REQUEST_KEY_UNIQUE, "order_fulfillments_shipment_unique", "order_fulfillments.shipment_id"]);
}

/** One fulfilment per order and request key, as PostgreSQL and the SQLite engines name the index. */
export const FULFILMENT_REQUEST_KEY_UNIQUE = [
    "order_fulfillments_order_request_key_unique",
    "order_fulfillments.order_id, order_fulfillments.request_key",
] as const;

// ─────────────────────────────────────────
// Manual actions: send, picked up, service done
// ─────────────────────────────────────────

const HANDOVER_ORDER_STATUSES = new Set<string>([
    OrderStatus.CONFIRMED,
    OrderStatus.SHIPPED,
    OrderStatus.DELIVERED,
]);

export interface OwnRiderParcelInput {
    courierName?: string;
    trackingId?: string;
    trackingUrl?: string;
    note?: string;
    /** What the rider collects for this parcel, in integer minor units of the order's currency. */
    shipmentAmountMinor?: number;
}

export interface RecordOrderFulfilmentInput {
    /** Idempotency key: a repeat returns the first fulfilment. */
    requestKey: string;
    kind: ManualFulfilmentKind;
    lines?: readonly FulfilmentLineInput[];
    /** `ship` only: the own-rider parcel this fulfilment creates. */
    parcel?: OwnRiderParcelInput;
    /** `pickup`/`service` only: cash on delivery taken in the same action (integer minor units). */
    cashReceivedMinor?: number;
    /** Who took the cash; defaults to the store counter. */
    collectedBy?: string;
}

export interface RecordOrderFulfilmentResult {
    orderId: string;
    fulfillmentId: string;
    kind: FulfillmentType;
    lines: FulfilmentLineRecord[];
    shipmentId: string | null;
    orderStatus: string;
    fulfillmentStatus: string;
    replayed: boolean;
    /** The parcel completed every ship line (legacy `isFinalShipment`). */
    isFinalShipment: boolean;
    /** Internal cache signal; API responses must not expose it. */
    availabilityTransitionVariantIds: string[];
    /** Present when this action moved the order to shipped. */
    statusChange?: {
        orderId: string;
        previousStatus: string;
        newStatus: string;
        version: number;
    };
    /** Present when this action (pickup / service) delivered the order. */
    delivered?: StatusUpdateResult;
    /** Everything is handed over but money is still due: record it to deliver. */
    awaitingPayment: boolean;
}

async function readOrderForFulfilment(db: Database, orderId: string) {
    const order = await db.select({
        id: orders.id,
        status: orders.status,
        version: orders.version,
        fulfillmentStatus: orders.fulfillmentStatus,
        requiresShipping: orders.requiresShipping,
        paymentMethod: orders.paymentMethod,
        paymentStatus: orders.paymentStatus,
        totalAmountMinor: orders.totalAmountMinor,
        paidAmountMinor: orders.paidAmountMinor,
        balanceDueMinor: orders.balanceDueMinor,
        paymentTermsDays: orders.paymentTermsDays,
        currencyCode: orders.currencyCode,
        currencyDecimalPlaces: orders.currencyDecimalPlaces,
        shipmentClaimId: orders.shipmentClaimId,
        shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
        // The claim's own attempt row: an expired claim with none (or a failed one) does not lock.
        shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
        deletedAt: orders.deletedAt,
    }).from(orders).where(eq(orders.id, orderId)).get();
    if (!order || order.deletedAt) throw new NotFoundError("Order not found");
    return order;
}

/**
 * A request key names one hand-over: a repeat replays it only when it asks the
 * same thing in every field the server stored (its kind; its lines when it
 * names them; the cash taken at the counter; the own-rider parcel's courier,
 * tracking, note and collect amount, normalized as they were written). A
 * different hand-over under the key is refused as already used, never answered
 * as done.
 */
async function assertSameHandOver(
    db: Database,
    orderId: string,
    replay: NonNullable<Awaited<ReturnType<typeof findFulfilmentByRequestKey>>>,
    input: RecordOrderFulfilmentInput,
): Promise<void> {
    const asked = (lines: ReadonlyArray<{ id: string; quantity: number }>) =>
        JSON.stringify([...lines].sort((left, right) => left.id.localeCompare(right.id)).map((line) => [line.id, line.quantity]));
    const sameLines = input.lines === undefined
        || asked(input.lines.map((line) => ({ id: line.itemId, quantity: line.quantity })))
            === asked(replay.lines.map((line) => ({ id: line.orderItemId, quantity: line.quantity })));
    const currency = resolveOrderCurrencySnapshot(await readOrderForFulfilment(db, orderId));
    const asMinor = (value: number | null | undefined) => (value == null ? null : onCashOnDeliveryIncrementMinor(value, currency));
    const sameCash = asMinor(input.cashReceivedMinor) === replay.cashCollectedMinor;
    // A replay with a parcel row compares an absent parcel as one with every field empty.
    let sameParcel = replay.shipmentId === null;
    if (replay.shipmentId) {
        const parcel = await db.select({
            courierName: deliveryShipments.courierName, trackingId: deliveryShipments.trackingId,
            trackingUrl: deliveryShipments.trackingUrl, note: deliveryShipments.note, shipmentAmountMinor: deliveryShipments.shipmentAmountMinor,
        }).from(deliveryShipments).where(eq(deliveryShipments.id, replay.shipmentId)).get();
        const text = (value: string | undefined) => value?.trim() || null;
        sameParcel = parcel !== undefined
            && parcel.courierName === text(input.parcel?.courierName) && parcel.trackingId === text(input.parcel?.trackingId)
            && parcel.trackingUrl === text(input.parcel?.trackingUrl) && parcel.note === text(input.parcel?.note)
            && parcel.shipmentAmountMinor === asMinor(input.parcel?.shipmentAmountMinor);
    }
    if (replay.kind !== input.kind || !sameLines || !sameCash || !sameParcel) {
        throw new AppError(422, "idempotency_key_reused", "This request key was already used for another hand-over. Start a new one.");
    }
}

async function replayResult(
    db: Database,
    orderId: string,
    replay: NonNullable<Awaited<ReturnType<typeof findFulfilmentByRequestKey>>>,
): Promise<RecordOrderFulfilmentResult> {
    const order = await readOrderForFulfilment(db, orderId);
    return {
        orderId,
        fulfillmentId: replay.id,
        kind: replay.kind,
        lines: replay.lines,
        shipmentId: replay.shipmentId,
        orderStatus: order.status,
        fulfillmentStatus: order.fulfillmentStatus,
        replayed: true,
        isFinalShipment: order.fulfillmentStatus === FulfillmentStatus.COMPLETE,
        availabilityTransitionVariantIds: [],
        awaitingPayment: await waitsForMoney(db, order, replay.kind, completesHandOver(replay.kind, await selectLedgerItems(db, orderId), new Map())),
    };
}

function normalizeRequestKey(value: string): string {
    const key = value.trim();
    if (key.length < 1 || key.length > 200) throw new ValidationError("A request key is required.");
    return key;
}

/**
 * Hands order lines over (Wave A §2.2–§2.5): one CAS on the order version,
 * the fulfilment, its lines, the cash taken at the counter and — for an
 * own-rider parcel — the parcel row, in one batch. The last ship line moves a
 * confirmed order to shipped; the last pickup or service line of an order that
 * ships nothing delivers it once its money is settled. That status and its
 * stock commit in the same batch, so a repeat of the request key never finds
 * a hand-over with a step missing. `prepareOrderFulfilment` does every read
 * and refusal and writes nothing: an agent's hand-over is prepared before the
 * merchant is asked to approve it, and `recordOrderFulfilment` runs its plan.
 */
export async function prepareOrderFulfilment(db: Database, orderId: string, input: RecordOrderFulfilmentInput) {
    const requestKey = normalizeRequestKey(input.requestKey);
    const replay = await findFulfilmentByRequestKey(db, orderId, requestKey);
    if (replay) {
        await assertSameHandOver(db, orderId, replay, input);
        return { kind: "replay" as const, result: await replayResult(db, orderId, replay) };
    }

    const order = await readOrderForFulfilment(db, orderId);
    assertNoActiveShipmentClaim(order);
    // Nothing is handed over while staff review a hold.
    await assertOrderNotOnHold(db, orderId);
    await assertNoRefundLocksOrder(db, orderId);
    await assertNoActivePaymentSessionAttempt(db, orderId);
    if (!HANDOVER_ORDER_STATUSES.has(order.status)) {
        throw new ValidationError(
            order.status === OrderStatus.CANCELLED || order.status === OrderStatus.RETURNED
                ? "A cancelled or returned order can't be handed over."
                : "Confirm the order before handing it over.",
        );
    }
    if (input.parcel && input.kind !== "ship") {
        throw new ValidationError("Parcel details are only for items you send.");
    }
    if (input.cashReceivedMinor !== undefined && input.kind === "ship") {
        throw new ValidationError(
            "Record the cash when the rider brings it back: send the parcel without cash, then record the collected cash on the order.",
            { field: "cashReceivedMinor", reason: "recorded_elsewhere", what: "Cash collected on delivery", operations: ["dashboard.orders.cod_update"] },
        );
    }
    const currency = resolveOrderCurrencySnapshot(order);
    const shipmentAmountMinor = input.parcel?.shipmentAmountMinor == null
        ? null
        : onCashOnDeliveryIncrementMinor(input.parcel.shipmentAmountMinor, currency);

    const items = await selectLedgerItems(db, orderId);
    const lines = resolveFulfilmentLines(items, input.kind, input.lines);

    // Cash at the counter is validated before anything is written.
    let cashCollection: { collectedBy: string; collectedAmountMinor: number } | null = null;
    if (input.cashReceivedMinor !== undefined) {
        if (order.paymentMethod !== PaymentMethod.COD) {
            throw new ValidationError("Only a cash-on-delivery order takes cash at the counter.");
        }
        const normalized = validateCODCollectionDetails(order, {
            collectedBy: input.collectedBy?.trim() || "Store counter",
            collectedAmountMinor: onCashOnDeliveryIncrementMinor(input.cashReceivedMinor, currency),
        });
        if (normalized.aboveMinor > 0) throw new ValidationError("Give the change back, then record the exact balance as the cash taken.");
        cashCollection = {
            collectedBy: normalized.collectedBy,
            collectedAmountMinor: normalized.collectedAmountMinor,
        };
    }

    const fulfilledAfter = new Map(items.map((item) => [item.id, item.fulfilledQuantity]));
    for (const line of lines) {
        fulfilledAfter.set(line.orderItemId, (fulfilledAfter.get(line.orderItemId) ?? 0) + line.quantity);
    }
    const complete = completesHandOver(input.kind, items, fulfilledAfter);
    const awaitingPayment = !cashCollection && await waitsForMoney(db, order, input.kind, complete);
    // The status this hand-over brings the order to, or null: units or money
    // are still missing, or the order is delivered already.
    let reaches: typeof OrderStatus.SHIPPED | typeof OrderStatus.DELIVERED | null = null;
    if (complete && input.kind === "ship" && order.status !== OrderStatus.DELIVERED) reaches = OrderStatus.SHIPPED;
    if (complete && input.kind !== "ship" && order.status === OrderStatus.CONFIRMED && !awaitingPayment) reaches = OrderStatus.DELIVERED;
    // The units leave with the hand-over, from the order's location: refuse
    // before recording anything when it lacks them. A status change takes the
    // order's stock itself; a hand-over that leaves the order open takes its own.
    if (reaches) await assertOrderStockCoverable(db, orderId);
    const stock = reaches ? null : await prepareHandOverStock(db, orderId, lines);
    return { kind: "record" as const, requestKey, order, shipmentAmountMinor, lines, cashCollection, complete, reaches, awaitingPayment, stock };
}

/** How often a batch whose stock another order moved meanwhile is prepared again. */
const STOCK_ATTEMPTS = 3;

/**
 * Sends one batch with an open order's stock in it. A SKU another order moved
 * since the stock was prepared rolls the batch back: it is prepared again.
 */
async function commitWithStock<T>(
    db: Database,
    statements: readonly Statement[],
    prepareStock: () => Promise<OpenOrderStock>,
    prepared?: OpenOrderStock,
): Promise<{ results: T; stock: OpenOrderStock }> {
    for (let attempt = 1; ; attempt += 1) {
        const stock = attempt === 1 && prepared ? prepared : await prepareStock();
        try {
            const results = await safeBatch(db, [...statements, ...stock.statements] as never) as unknown as T;
            await stock.afterCommit();
            return { results, stock };
        } catch (error) {
            const refusal = stock.translateError(error);
            if (refusal) throw refusal;
            if (!isOrderInventoryConflictError(error) || attempt >= STOCK_ATTEMPTS) throw error;
        }
    }
}

/**
 * Hands order lines over: `prepareOrderFulfilment`, then the batch and what
 * follows it (see above).
 */
export async function recordOrderFulfilment(
    db: Database,
    orderId: string,
    input: RecordOrderFulfilmentInput,
    actor: { type: "admin" | "system"; id: string | null },
): Promise<RecordOrderFulfilmentResult> {
    const plan = await prepareOrderFulfilment(db, orderId, input);
    if (plan.kind === "replay") return plan.result;
    const { requestKey, order, shipmentAmountMinor, lines, cashCollection, complete, reaches, awaitingPayment, stock } = plan;

    const fulfillmentId = createFulfilmentId();
    const shipmentId = input.kind === "ship"
        ? `shp_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`
        : null;
    const prepareWrites = async () => {
        // The cash comes first, prepared from the order this hand-over read; the hand-over follows on its version.
        const cash = cashCollection ? await prepareCODCollection(db, { orderId, ...cashCollection }) : null;
        if (cash && (cash.alreadyRecorded || cash.fromVersion !== order.version)) throw new ConflictError(ORDER_CHANGED_MESSAGE);
        const version = cash?.nextVersion ?? order.version;
        const claimCondition = and(
            eq(orders.id, orderId),
            eq(orders.version, version),
            eq(orders.status, order.status),
            noActiveShipmentClaimCondition(),
            noRefundLocksOrderForIdCondition(orderId),
            noActivePaymentSessionAttemptForOrderIdCondition(orderId),
            noOpenOrderHoldCondition(orderId),
        )!;
        const statements: Statement[] = [
            ...(cash?.statements ?? []),
            // Test the original authority before writing. Observing version N+1
            // afterwards cannot prove this command won: another writer may own it.
            buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${claimCondition})`, FULFILMENT_CLAIM_GUARD),
            db.update(orders).set({
                fulfillmentStatus: orderFulfilmentStatusSql(orderId, lines.reduce((total, line) => total + line.quantity, 0)),
                version: version + 1,
                updatedAt: sql`unixepoch()`,
            }).where(claimCondition) as Statement,
        ];
        if (shipmentId) {
            statements.push(db.insert(deliveryShipments).values({
                id: shipmentId,
                orderId,
                providerType: "manual",
                trackingId: input.parcel?.trackingId?.trim() || null,
                trackingUrl: input.parcel?.trackingUrl?.trim() || null,
                courierName: input.parcel?.courierName?.trim() || null,
                status: ShipmentStatus.IN_TRANSIT,
                rawStatus: ShipmentStatus.IN_TRANSIT,
                note: input.parcel?.note?.trim() || null,
                shipmentAmountMinor,
                isFinalShipment: complete,
                metadata: JSON.stringify({ requestKey }),
                createdAt: sql`unixepoch()`,
                updatedAt: sql`unixepoch()`,
            }) as Statement);
        }
        statements.push(...buildFulfilmentInsertStatements(db, {
            fulfillmentId,
            orderId,
            kind: input.kind,
            requestKey,
            actor,
            shipmentId,
            cashCollectedMinor: cashCollection?.collectedAmountMinor ?? null,
            lines,
        }));
        return { statements, fromVersion: order.version, nextVersion: version + 1 };
    };

    let change: StatusUpdateResult | undefined;
    let availabilityTransitionVariantIds: string[];
    try {
        if (reaches) {
            change = await applyOrderStatusChange(db, orderId, reaches, undefined, { generic: false, before: prepareWrites, handsOver: true });
            ({ availabilityTransitionVariantIds } = change);
        } else {
            const { statements } = await prepareWrites();
            const committed = await commitWithStock(db, statements, () => prepareHandOverStock(db, orderId, lines), stock!);
            ({ availabilityTransitionVariantIds } = committed.stock);
        }
    } catch (error) {
        const raced = await findFulfilmentByRequestKey(db, orderId, requestKey).catch(() => null);
        if (raced) {
            await assertSameHandOver(db, orderId, raced, input);
            return replayResult(db, orderId, raced);
        }
        if (isBatchGuardError(error, FULFILMENT_CLAIM_GUARD) || isCODCollectionConflictError(error) || isLedgerBoundsError(error) || isOrderInventoryConflictError(error)) {
            throw new ConflictError(ORDER_CHANGED_MESSAGE);
        }
        throw error;
    }

    // The badge as the batch's own ledger rows left it.
    const { fulfillmentStatus } = await readOrderForFulfilment(db, orderId);
    return {
        orderId,
        fulfillmentId,
        kind: input.kind,
        lines,
        shipmentId,
        orderStatus: reaches ?? order.status,
        fulfillmentStatus,
        replayed: false,
        isFinalShipment: input.kind === "ship" && complete,
        availabilityTransitionVariantIds,
        ...(reaches === OrderStatus.SHIPPED && order.status !== OrderStatus.SHIPPED
            ? {
                statusChange: {
                    orderId,
                    previousStatus: order.status,
                    newStatus: OrderStatus.SHIPPED,
                    // The hand-over's own version, then the status's.
                    version: order.version + 2,
                },
            }
            : {}),
        ...(reaches === OrderStatus.DELIVERED ? { delivered: change } : {}),
        awaitingPayment,
    };
}

// ─────────────────────────────────────────
// Void: an own-rider parcel came back
// ─────────────────────────────────────────

export interface VoidOrderFulfilmentResult {
    orderId: string;
    fulfillmentId: string;
    /** Units put back on the unsent list. */
    quantity: number;
    /** The order's badge after the void (absent on a replay). */
    fulfillmentStatus?: string;
    replayed: boolean;
}

async function readFulfilment(db: Database, orderId: string, fulfillmentId: string) {
    const row = await db.select({
        id: orderFulfillments.id,
        kind: orderFulfillments.kind,
        status: orderFulfillments.status,
        shipmentId: orderFulfillments.shipmentId,
        requestKey: orderFulfillments.requestKey,
        locationId: orderFulfillments.locationId,
        providerType: deliveryShipments.providerType,
        providerId: deliveryShipments.providerId,
        // Aliased: two `status` columns in one join collide by name.
        shipmentStatus: sql<string | null>`${deliveryShipments.status}`.as("shipment_status"),
    }).from(orderFulfillments)
        .leftJoin(deliveryShipments, eq(deliveryShipments.id, orderFulfillments.shipmentId))
        .where(and(eq(orderFulfillments.id, fulfillmentId), eq(orderFulfillments.orderId, orderId)))
        .get();
    if (!row) throw new NotFoundError("Fulfilment not found");
    const lines = await db.select({
        orderItemId: orderFulfillmentLines.orderItemId,
        quantity: orderFulfillmentLines.quantity,
    }).from(orderFulfillmentLines).where(eq(orderFulfillmentLines.fulfillmentId, fulfillmentId)).all();
    return { ...row, lines };
}

/**
 * Voids one fulfilment of an order that is still confirmed (nothing
 * delivered yet): its units go back on the unfulfilled list, to send again or
 * cancel (R3-ORD-04), and back on the shelf they left, held for the order
 * again. A courier-booked parcel's status belongs to the courier.
 */
export async function voidOrderFulfilment(
    db: Database,
    orderId: string,
    fulfillmentId: string,
    /** The order version the caller read; a change since refuses (exact under the write's version CAS). */
    options: { expectedVersion?: number } = {},
): Promise<VoidOrderFulfilmentResult> {
    const fulfilment = await readFulfilment(db, orderId, fulfillmentId);
    const quantity = fulfilment.lines.reduce((sum, line) => sum + line.quantity, 0);
    if (fulfilment.status === "voided") {
        return { orderId, fulfillmentId, quantity, replayed: true };
    }
    const order = await readOrderForFulfilment(db, orderId);
    if (options.expectedVersion !== undefined && order.version !== options.expectedVersion) {
        throw new OrderRevisionConflictError();
    }
    // The same rule the dashboard shows as `canVoid`.
    switch (fulfilmentVoidBlockedReason({
        status: fulfilment.status,
        shipmentId: fulfilment.shipmentId,
        shipmentProviderType: fulfilment.providerType,
        shipmentProviderId: fulfilment.providerId,
        shipmentStatus: fulfilment.shipmentStatus,
        orderStatus: order.status,
    })) {
        case "courier":
            throw new ValidationError("The courier reports this parcel's status. Check it with the courier.");
        case "delivered":
            throw new ValidationError("This parcel was already delivered.");
        case "order_not_confirmed":
            throw new ValidationError(order.status === OrderStatus.SHIPPED
                ? "Everything was sent: use Mark returned for the whole order."
                : "This can't be taken back now. Reload to see the latest.");
        default:
            break;
    }
    assertNoActiveShipmentClaim(order);
    const claimedVersion = order.version + 1;
    const claimCondition = and(
        eq(orders.id, orderId),
        eq(orders.version, order.version),
        eq(orders.status, OrderStatus.CONFIRMED),
        noActiveShipmentClaimCondition(),
    )!;
    const statements: Statement[] = [
        buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${claimCondition})`, FULFILMENT_CLAIM_GUARD),
        db.update(orders).set({
            fulfillmentStatus: orderFulfilmentStatusSql(orderId, -quantity),
            version: claimedVersion,
            updatedAt: sql`unixepoch()`,
        }).where(claimCondition).returning({ fulfillmentStatus: orders.fulfillmentStatus }) as Statement,
        db.update(orderFulfillments).set({
            status: "voided",
            voidedAt: sql`unixepoch()`,
        }).where(and(
            eq(orderFulfillments.id, fulfillmentId),
            eq(orderFulfillments.status, "active"),
        )) as Statement,
    ];
    if (fulfilment.shipmentId) {
        // Staff are an own-courier parcel's courier: taking it back reports it
        // returned. A parcel the machine takes no such report from (settled
        // otherwise) refuses the whole void, so staff hear it instead of a
        // parcel left as it was.
        // (A guard refuses the whole batch wherever it sits; the claim's update stays second, where its badge is read.)
        statements.push(buildBatchGuard(db, sql`NOT EXISTS (
            SELECT 1 FROM ${deliveryShipments}
            WHERE ${deliveryShipments.id} = ${fulfilment.shipmentId}
              AND ${notInArray(deliveryShipments.status, [...shipmentMoveSources(ShipmentStatus.RETURNED, "courier")])}
        )`, PARCEL_SETTLED_GUARD));
        statements.push(shipmentMove(db, ShipmentStatus.RETURNED, "courier", eq(deliveryShipments.id, fulfilment.shipmentId), {
            rawStatus: ShipmentStatus.RETURNED,
        }) as Statement);
    }
    try {
        const { results: [, claimed] } = await commitWithStock<[unknown, Array<{ fulfillmentStatus: string }>]>(
            db, statements, () => prepareTakenBackStock(db, orderId, fulfilment.lines, fulfilment.locationId));
        return {
            orderId,
            fulfillmentId,
            quantity,
            // The claim's update (after its guard) reports the badge it wrote.
            fulfillmentStatus: claimed[0]!.fulfillmentStatus,
            replayed: false,
        };
    } catch (error) {
        if (isBatchGuardError(error, FULFILMENT_CLAIM_GUARD)) {
            throw await orderWriteConflict(db, orderId, options.expectedVersion);
        }
        if (isOrderInventoryConflictError(error)) throw new ConflictError(ORDER_CHANGED_MESSAGE);
        if (isBatchGuardError(error, PARCEL_SETTLED_GUARD)) {
            throw new ConflictError("This parcel's delivery is already settled, so it can't be taken back. Record a return instead.");
        }
        throw error;
    }
}

/**
 * A parcel that carries fulfilled units is order evidence: its row can't be
 * deleted (the ledger's foreign key restricts it). Void the fulfilment, or
 * let the courier's status move it, instead.
 */
export async function assertShipmentDeletable(db: Database, shipmentId: string): Promise<void> {
    const linked = await db.select({ id: orderFulfillments.id })
        .from(orderFulfillments)
        .where(eq(orderFulfillments.shipmentId, shipmentId))
        .get();
    if (linked) {
        throw new ConflictError("This parcel carries items that were handed over, so it can't be deleted. Void it on the order instead.");
    }
}

// ─────────────────────────────────────────
// Courier bookings (F11)
// ─────────────────────────────────────────

/**
 * A courier booking hands every unsent `ship` line to the courier: record
 * them as one system fulfilment linked to the parcel, its stock with it (a
 * location that lacks the units refuses both). Idempotent per parcel
 * (and a no-op once every ship line is handed over), so booking retries,
 * repairs and webhooks can all call it.
 */
export async function recordCourierBookingFulfilment(
    db: Database,
    orderId: string,
    requestedShipmentId: string | null,
): Promise<{ fulfillmentId: string | null; lines: FulfilmentLineRecord[]; recorded: boolean }> {
    const shipmentId = await resolveCourierParcelId(db, orderId, requestedShipmentId);
    const requestKey = `courier:${shipmentId ?? "order"}`;
    const existing = await findFulfilmentByRequestKey(db, orderId, requestKey);
    if (existing) return { fulfillmentId: existing.id, lines: existing.lines, recorded: false };
    if (shipmentId) {
        const linked = await db.select({ id: orderFulfillments.id })
            .from(orderFulfillments)
            .where(and(eq(orderFulfillments.shipmentId, shipmentId), eq(orderFulfillments.status, "active")))
            .get();
        if (linked) return { fulfillmentId: linked.id, lines: [], recorded: false };
    }
    const items = await selectLedgerItems(db, orderId);
    const lines = items
        .filter((item) => lineType(item) === "ship" && item.fulfilledQuantity < item.quantity)
        .map((item) => ({ orderItemId: item.id, quantity: item.quantity - item.fulfilledQuantity }));
    if (lines.length === 0) return { fulfillmentId: null, lines: [], recorded: false };
    const fulfillmentId = createFulfilmentId();
    try {
        await commitWithStock(db, [
            ...buildFulfilmentInsertStatements(db, {
                fulfillmentId,
                orderId,
                kind: "ship",
                requestKey,
                actor: { type: "system", id: null },
                shipmentId,
                lines,
            }),
            db.update(orders).set({
                fulfillmentStatus: orderFulfilmentStatusSql(orderId),
                version: sql`${orders.version} + 1`,
                updatedAt: sql`unixepoch()`,
            }).where(eq(orders.id, orderId)) as Statement,
        ], () => prepareHandOverStock(db, orderId, lines));
    } catch (error) {
        const raced = await findFulfilmentByRequestKey(db, orderId, requestKey).catch(() => null);
        if (raced) return { fulfillmentId: raced.id, lines: raced.lines, recorded: false };
        if (isLedgerBoundsError(error)) {
            throw new ConflictError("Some of this order's items were handed over meanwhile. Reload and review the order.");
        }
        throw error;
    }
    return { fulfillmentId, lines, recorded: true };
}

/**
 * What a courier's yes changes, in one batch: the parcel booked, its units
 * handed over and out of stock, the order sent and its claim ended, the
 * timeline line and the buyer's message. All of it or nothing: a caller whose
 * commit fails holds the booking for staff, whose Repair commits it here again.
 */
export async function commitCourierBooking(
    db: Database,
    input: {
        orderId: string;
        shipmentId: string;
        /** The row still waits for the courier's answer, or for staff. */
        from: "creating" | "reconcile_required";
        booking: BookedParcel;
        courierName: string | null;
        actorId: string | null;
        /** `delivered` when the order already is. */
        orderStatus?: typeof OrderStatus.SHIPPED | typeof OrderStatus.DELIVERED;
    },
): Promise<StatusUpdateResult> {
    const { orderId, shipmentId, booking } = input;
    const parcel = and(eq(deliveryShipments.id, shipmentId), eq(deliveryShipments.status, input.from));
    const before = async () => {
        const [order, items] = await Promise.all([
            db.select({ version: orders.version }).from(orders).where(eq(orders.id, orderId)).get(),
            selectLedgerItems(db, orderId),
        ]);
        if (!order) throw new NotFoundError("Order not found");
        const lines = items
            .filter((item) => lineType(item) === "ship" && item.fulfilledQuantity < item.quantity)
            .map((item) => ({ orderItemId: item.id, quantity: item.quantity - item.fulfilledQuantity }));
        const claimed = and(eq(orders.id, orderId), eq(orders.version, order.version), eq(orders.shipmentClaimId, shipmentId))!;
        return {
            fromVersion: order.version,
            nextVersion: order.version + 1,
            statements: [
                buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${claimed})
                    AND EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${parcel})`, FULFILMENT_CLAIM_GUARD),
                shipmentMove(db, booking.status, input.from === "creating" ? "courier" : "store", parcel, booking) as Statement,
                ...(lines.length > 0 ? buildFulfilmentInsertStatements(db, {
                    fulfillmentId: createFulfilmentId(),
                    orderId,
                    kind: "ship",
                    requestKey: `courier:${shipmentId}`,
                    actor: { type: "system", id: null },
                    shipmentId,
                    lines,
                }) : []),
                db.update(orders).set({
                    fulfillmentStatus: orderFulfilmentStatusSql(orderId),
                    shipmentClaimId: null,
                    shipmentClaimExpiresAt: null,
                    version: order.version + 1,
                    updatedAt: sql`unixepoch()`,
                }).where(claimed) as Statement,
                requeueShipmentClaimParkedPaymentEvents(db, orderId) as Statement,
            ],
        };
    };
    try {
        return await applyOrderStatusChange(db, orderId, input.orderStatus ?? OrderStatus.SHIPPED, undefined, {
            generic: false,
            before,
            handsOver: true,
            endsClaim: shipmentId,
            announceUnchanged: true,
            event: {
                kind: "shipment_created",
                actorId: input.actorId,
                requestKey: `courier:${shipmentId}`,
                data: { courierName: input.courierName, trackingId: booking.trackingId ?? null, final: true },
            },
            // A parcel that ended before its booking was finished: the courier's own word tells the buyer.
            ...(isSettledShipment(booking.status) ? {} : {
                notify: {
                    source: "courier-booking",
                    notificationType: "order_shipped" as const,
                    dedupeKey: `shipment:${shipmentId}:order_shipped`,
                    ...(booking.trackingId ? { data: { trackingId: booking.trackingId } } : {}),
                },
            }),
        });
    } catch (error) {
        if (isBatchGuardError(error, FULFILMENT_CLAIM_GUARD) || isLedgerBoundsError(error)) throw new ConflictError(ORDER_CHANGED_MESSAGE);
        throw error;
    }
}

/**
 * The parcel a courier fulfilment links to: the given one when it exists on
 * this order, otherwise (a retry on an order already shipped) the latest
 * live courier parcel, or none.
 */
async function resolveCourierParcelId(
    db: Database,
    orderId: string,
    shipmentId: string | null,
): Promise<string | null> {
    if (shipmentId) {
        const parcel = await db.select({ id: deliveryShipments.id })
            .from(deliveryShipments)
            .where(and(eq(deliveryShipments.id, shipmentId), eq(deliveryShipments.orderId, orderId)))
            .get();
        if (parcel) return parcel.id;
    }
    const latest = await db.select({ id: deliveryShipments.id })
        .from(deliveryShipments)
        .where(and(
            eq(deliveryShipments.orderId, orderId),
            ne(deliveryShipments.providerType, "manual"),
            notInArray(deliveryShipments.status, [ShipmentStatus.CANCELLED, ShipmentStatus.FAILED]),
        ))
        .orderBy(desc(deliveryShipments.createdAt))
        .get();
    return latest?.id ?? null;
}

/** Shipment statuses at which the courier holds (or delivered) the units. */
const COURIER_HANDED_OVER_STATUSES = new Set<string>([
    ShipmentStatus.PICKED_UP,
    ShipmentStatus.IN_TRANSIT,
    ShipmentStatus.OUT_FOR_DELIVERY,
    ShipmentStatus.DELIVERED,
    ShipmentStatus.PARTIAL_DELIVERED,
    ShipmentStatus.DELIVERY_FAILED,
    ShipmentStatus.ON_HOLD,
]);

/**
 * Shipment statuses at which the units are in the store while their order
 * goes on: the booking was cancelled, or this parcel came back (an order
 * whose last parcel came back is `returned`, and its stock follows the order).
 */
const UNITS_IN_STORE_STATUSES = new Set<string>([
    ShipmentStatus.CANCELLED,
    ShipmentStatus.RETURNED,
]);

/** An order past these takes no units back from a courier's parcel here. */
const ORDER_KEEPS_PARCEL_STATUSES = new Set<string>([
    OrderStatus.SHIPPED,
    OrderStatus.DELIVERED,
    OrderStatus.COMPLETED,
    OrderStatus.RETURNED,
    OrderStatus.REFUNDED,
]);

/**
 * Keeps the ledger in step with a courier's parcel status (webhooks and
 * status refreshes). Call it with a handed-over status BEFORE moving the
 * order, so the delivered gate sees the lines; with a cancelled or returned
 * status AFTER the order went back to confirmed, so the units are unsent again.
 */
export async function syncCourierFulfilmentFromShipment(
    db: Database,
    shipmentId: string,
    shipmentStatus: string,
): Promise<{ recorded: boolean; voided: boolean }> {
    const shipment = await db.select({
        id: deliveryShipments.id,
        orderId: deliveryShipments.orderId,
        providerType: deliveryShipments.providerType,
    }).from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
    if (!shipment || shipment.providerType === "manual") return { recorded: false, voided: false };
    const status = shipmentStatus.toLowerCase();
    if (COURIER_HANDED_OVER_STATUSES.has(status)) {
        const result = await recordCourierBookingFulfilment(db, shipment.orderId, shipment.id);
        return { recorded: result.recorded, voided: false };
    }
    if (UNITS_IN_STORE_STATUSES.has(status)) {
        for (let attempt = 1; ; attempt += 1) {
            const order = await db.select({ status: orders.status, version: orders.version })
                .from(orders).where(eq(orders.id, shipment.orderId)).get();
            if (!order || ORDER_KEEPS_PARCEL_STATUSES.has(order.status)) {
                return { recorded: false, voided: false };
            }
            const lines = await db.select({
                fulfillmentId: orderFulfillments.id,
                locationId: orderFulfillments.locationId,
                orderItemId: orderFulfillmentLines.orderItemId,
                quantity: orderFulfillmentLines.quantity,
            }).from(orderFulfillments)
                .innerJoin(orderFulfillmentLines, eq(orderFulfillmentLines.fulfillmentId, orderFulfillments.id))
                .where(and(eq(orderFulfillments.shipmentId, shipment.id), eq(orderFulfillments.status, "active")))
                .all();
            if (lines.length === 0) return { recorded: false, voided: false };
            const { fulfillmentId } = lines[0]!;
            const unchanged = and(eq(orders.id, shipment.orderId), eq(orders.version, order.version))!;
            try {
                await commitWithStock(db, [
                    buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${unchanged})
                        AND EXISTS (SELECT 1 FROM ${orderFulfillments} WHERE ${orderFulfillments.id} = ${fulfillmentId} AND ${orderFulfillments.status} = 'active')`,
                    FULFILMENT_CLAIM_GUARD),
                    db.update(orderFulfillments).set({ status: "voided", voidedAt: sql`unixepoch()` })
                        .where(eq(orderFulfillments.id, fulfillmentId)) as Statement,
                    db.update(orders).set({
                        fulfillmentStatus: orderFulfilmentStatusSql(shipment.orderId),
                        version: order.version + 1,
                        updatedAt: sql`unixepoch()`,
                    }).where(unchanged) as Statement,
                ], () => prepareTakenBackStock(db, shipment.orderId, lines, lines[0]!.locationId));
                return { recorded: false, voided: true };
            } catch (error) {
                // The order moved since the read (its version is what the stock was prepared from): read it again.
                if (!isBatchGuardError(error, FULFILMENT_CLAIM_GUARD) || attempt >= STOCK_ATTEMPTS) throw error;
            }
        }
    }
    return { recorded: false, voided: false };
}

