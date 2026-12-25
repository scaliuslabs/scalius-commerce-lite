// src/lib/inventory/inventory-transitions.ts
// Centralized, idempotent inventory adjustment logic for order status changes.
//
// This module is the SINGLE SOURCE OF TRUTH for how inventory reacts to
// order status transitions. A command that changes an order's status sends
// prepareInventoryForStatusChange()'s statements in its own status batch;
// applyInventoryForStatusChange() runs them alone (repairs, payment flows).

import { catalogBuyerStateRefreshStatementsForSkus, effectiveLowStockThresholdSql } from "../products";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import {
    digitalLicenceKeys,
    inventoryLevels,
    inventoryLocations,
    inventoryMovements,
    orders,
    orderItems,
    InventoryPool,
    productVariants,
} from "@scalius/database/schema";
import { buildBatchGuard, isBatchGuardError, isDatabaseError, safeBatch, type Database } from "@scalius/database/client";
import { ConflictError, ValidationError } from "@scalius/core/errors";
import type { BatchItem } from "drizzle-orm/batch";
import { isInventoryReservationConflictError, prepareStockReservationBatch, type ReservationBatchItem } from "./reserve";
import { filterEquals, inJsonArray } from "../../utils/in-json-array";
import { qualifiedColumn } from "../../utils/qualified-column";
import { refreshLowStockAlerts } from "./alerts";
import { INVENTORY_MOVEMENT_ID_UNIQUE, readStockMovementClaims } from "./stock-movement-claims";
import type { ReservationEntry, StockOperationResult } from "./types";
import { validatePositiveQuantity } from "./validation";
import {
    buildInventoryLedgerV2Edge,
    getActiveReservationGeneration,
    getOrderHeldUnits,
    getReservationGenerationBalances,
    orderHoldCoversSql,
    type InventoryLedgerV2EdgeFields,
    type InventoryLedgerV2Event,
  ledgerVersionKeyRead,
} from "./ledger-v2";
import { restockedUnitsSql, unitsKeptBackSql } from "../order-kernel";
import { mapWithBoundedConcurrency } from "../../utils/bounded-concurrency";
import { resolveTrackedBuyerAvailabilityBand } from "@scalius/shared/buyer-availability";
import { isOrderOver } from "@scalius/shared/order-due";
import { ONLINE_STORE_CHANNEL_ID } from "@scalius/shared/sales-channels";
import {
    assertInventoryLocationCovers,
    defaultInventoryLocationIdSql,
    inventoryLocationErrorFrom,
    isInventoryLevelShortfallError,
    isInventoryLocationRequiredError,
    InventoryLocationShortfallError,
    resolveActiveInventoryLocation,
    resolveOrderFulfillmentLocation,
    selectActiveInventoryLocationIds,
    type InventoryLocationRef,
} from "./locations";

// The order statuses that end what the order still holds. A returned order's
// units come back with its returns, unit by unit, once somebody has them.
const STOCK_RESTORE_STATUSES = new Set(["cancelled", "refunded"]);

// Stock is permanently deducted when the order ships. A delivered webhook can
// arrive before the local order was marked shipped, so delivered also deducts
// reserved stock when needed.
// Pre-ship statuses (pending, processing, confirmed) keep stock as "reserved".
const STOCK_DEDUCT_STATUSES = new Set(["shipped", "delivered"]);
const STOCK_RESERVABLE_STATUSES = new Set(["incomplete", "pending", "processing", "confirmed"]);
const MAX_TRANSITION_RETRIES = 3;
const BASE_TRANSITION_BACKOFF_MS = 50;
const INVENTORY_DB_CONCURRENCY = 4;

export function isStockReservableStatus(status: string): boolean {
    return STOCK_RESERVABLE_STATUSES.has(status);
}

/**
 * Inventory action values tracked on each order:
 *
 *   "none"     — No inventory action yet (e.g. incomplete checkout)
 *   "reserved" — reservedStock was incremented (storefront checkout placed)
 *   "deducted" — stock was decremented & reservation released (payment confirmed / admin order)
 *   "restored" — stock was added back (order cancelled or returned after deduction)
 */
export type InventoryAction = "none" | "reserved" | "deducted" | "restored";
type InventoryPoolName = "regular" | "preorder" | "backorder";
type InventoryTransitionOperation = "deduct" | "release" | "reserve" | "restore";

export interface InventoryStatusTransitionImpact {
    inventoryAction: InventoryAction;
    availabilityTransitionVariantIds: string[];
}

export interface ClaimedInventoryEntryBatchInput {
    orderId: string;
    operation: "restore";
    entries: ReservationEntry[];
    /** Stable logical-operation key. Replaying the same key and payload is a no-op. */
    claimKey: string;
    pool: InventoryPoolName;
    /** Operator responsible for this explicit inventory mutation. */
    createdBy?: string | null;
    /**
     * The active location the units go back to (a return receipt's restock
     * location). Omitted, units return to the location they were deducted from.
     */
    locationId?: string | null;
}

interface InventoryTransitionResult {
    success: boolean;
    results: StockOperationResult[];
    error?: string;
}

type SQLiteBatchItem = BatchItem<"sqlite">;

type InventoryTransitionOrder = {
    id: string;
    status: string;
    paymentStatus: string;
    inventoryAction: string;
    inventoryPool: string;
    version: number;
    /** Where the order's stock leaves from; null = the default location. */
    fulfillmentLocationId: string | null;
    /** The channel the order sells from: a re-reservation takes only units it can sell. */
    salesChannelId: string;
};

type InventoryVariantState = {
    id: string;
    stock: number;
    reservedStock: number;
    preorderStock: number;
    stockVersion: number;
    trackInventory: boolean;
    lowStockThreshold: number | null;
    allowPreorder: boolean;
    allowBackorder: boolean;
    backorderLimit: number;
};

export interface ClaimedInventoryEntryBatchImpact {
    movementIds: string[];
    availabilityTransitionVariantIds: string[];
    /** The location each SKU's units went back to. */
    locationIdByVariant: Record<string, string | null>;
}

type InventoryTransitionMovementClaim = {
    id: string;
    variantId: string;
    orderId: string;
    type: "reserved" | "preorder_reserved" | "deducted" | "preorder_deducted" | "released" | "restored";
    quantity: number;
    notes: string;
    createdBy: string | null;
    /** Deducts and restores name where units moved; reserves and releases move none. */
    locationId: string | null;
} & InventoryLedgerV2EdgeFields;

function buyerCapacity(
    state: InventoryVariantState,
    pool: InventoryPoolName,
): number {
    if (!state.trackInventory) return Number.POSITIVE_INFINITY;
    if (pool === "preorder") {
        return state.allowPreorder ? Math.max(0, state.preorderStock) : 0;
    }
    if (pool === "backorder") {
        if (!state.allowBackorder) return 0;
        return state.backorderLimit > 0
            ? Math.max(0, state.backorderLimit - state.reservedStock)
            : Number.POSITIVE_INFINITY;
    }
    return Math.max(0, state.stock - state.reservedStock);
}

function hasBuyerCapacityTransition(
    before: InventoryVariantState,
    after: InventoryVariantState,
    pool: InventoryPoolName,
): boolean {
    const beforeCapacity = buyerCapacity(before, pool);
    const afterCapacity = buyerCapacity(after, pool);
    if (!Number.isFinite(beforeCapacity) && !Number.isFinite(afterCapacity)) return false;
    if (pool !== "regular") return (beforeCapacity > 0) !== (afterCapacity > 0);
    return resolveTrackedBuyerAvailabilityBand(beforeCapacity, before.lowStockThreshold)
        !== resolveTrackedBuyerAvailabilityBand(afterCapacity, after.lowStockThreshold);
}

const ORDER_INVENTORY_CONFLICT = "order_inventory_conflict";

/**
 * A release or deduct the order's own ledger does not back. `planHeldEntries`
 * settles every case it can; this is what is left, with what a person can do.
 */
function reservationNotOpen(
    orderId: string,
    variantId: string,
    held: number,
    needed: number,
    operation: InventoryTransitionOperation,
    cause: "stock_left" | "hold_released" | "stock_missing" | "held_number_wrong" | "changed" = "changed",
): ConflictError {
    const message = cause === "stock_left"
        ? `Order ${orderId}'s units of SKU ${variantId} already left stock with a shipment, so cancelling cannot release them. Mark the order shipped first (that takes nothing more), then cancel or return it to put them back.`
        : cause === "hold_released"
            ? `Order ${orderId} no longer holds its units of SKU ${variantId}: they were released, it needs ${needed}, and every unit left is held for other orders. Add stock first, or cancel this order.`
            : cause === "stock_missing"
                ? `Order ${orderId} needs ${needed} of SKU ${variantId}, and the stock has ${Math.max(0, held)}. Count the item and correct its stock, then try again.`
                : cause === "held_number_wrong"
                    ? `Order ${orderId} holds ${needed} of SKU ${variantId}, and the item's number of units held for orders is only ${Math.max(0, held)}. That number is wrong, and neither a count nor another try corrects it. Nothing was changed: ask whoever looks after this shop's software.`
            : `Order ${orderId}'s stock changed while it was being updated. Reload the order and try again.`;
    return new ConflictError(message, {
        reason: "reservation_not_open", cause, orderId, variantId, operation, held: Math.max(0, held), needed,
    });
}

/**
 * Each SKU's units the order still holds, and the units its ledger shows
 * already deducted and not restored, from the order's own ledger-v2 rows.
 */
function orderLedgerUnits(movements: readonly TransitionMovementRow[], orderId: string, variantId: string, pool: InventoryPoolName) {
    const own = movements.filter((movement) => movement.ledgerVersion === 2 && movement.variantId === variantId && movement.pool === pool);
    const out = own.reduce((total, movement) => total
        + (movement.type === "deducted" || movement.type === "preorder_deducted" ? movement.quantity : 0)
        - (movement.type === "restored" ? movement.quantity : 0), 0);
    return { held: getOrderHeldUnits(own, { orderId, variantId, pool }), out };
}

/**
 * The ledger, not `inventory_action`, says what an order holds. A release
 * takes only what the order still holds: a cancelled order must hold
 * nothing, and units already released need no second release; a release of
 * units that left with a parcel is refused (releasing cannot put them on the
 * shelf). A deduct's entry is how many units must be out: those its parcels
 * already took need no second deduct, and one the order no longer holds (a
 * full refund released it) is reserved again first (`reserve`), refused
 * when every unit left is another order's, unless they are `gone` with their
 * courier already: whatever is promised to others, they are not on the shelf.
 */
function planHeldEntries(
    order: InventoryTransitionOrder,
    operation: "release" | "deduct",
    entries: readonly ReservationEntry[],
    pool: InventoryPoolName,
    movements: readonly TransitionMovementRow[],
    planned: Map<string, { held: number; out: number }>,
    /** SKUs whose units an earlier write already moved: purged as a replay is. */
    settled: Set<string>,
    variants: ReadonlyMap<string, InventoryVariantState>,
    gone = false,
): { kept: ReservationEntry[]; reserve: ReservationEntry[] } {
    const kept: ReservationEntry[] = [];
    const reserve: ReservationEntry[] = [];
    for (const entry of entries) {
        const variant = variants.get(entry.variantId);
        // A SKU that is gone is refused as such further on.
        if (!variant) {
            kept.push(entry);
            continue;
        }
        const left = planned.get(entry.variantId) ?? orderLedgerUnits(movements, order.id, entry.variantId, pool);
        const held = Math.max(0, left.held);
        const take = operation === "deduct" ? Math.max(0, entry.quantity - left.out) : Math.min(entry.quantity, held);
        if (take < entry.quantity) {
            if (operation === "release" && left.out > 0) {
                throw reservationNotOpen(order.id, entry.variantId, held, entry.quantity, operation, "stock_left");
            }
            settled.add(entry.variantId);
        }
        const missing = take - held;
        if (missing > 0) {
            if (!gone && pool !== "backorder" && freeUnits(variant, pool) < missing) {
                throw reservationNotOpen(order.id, entry.variantId, held, entry.quantity, operation, "hold_released");
            }
            reserve.push({ ...entry, quantity: missing });
        }
        planned.set(entry.variantId, {
            held: Math.max(0, held - take),
            out: operation === "deduct" ? left.out + take : left.out,
        });
        if (take > 0) kept.push({ ...entry, quantity: take });
    }
    return { kept, reserve };
}

/** Units no order holds. */
function freeUnits(variant: InventoryVariantState, pool: InventoryPoolName): number {
    return pool === "preorder" ? variant.preorderStock : variant.stock - variant.reservedStock;
}

/**
 * A status change's stock, prepared for the caller's own write batch: the
 * ledger-v2 movements with their stockVersion CAS, the buyer-state refresh,
 * the order's `inventory_action` flip, and a final guard proving every
 * movement and the flip landed. The caller sends `statements` after its own
 * status CAS (and the guard that proves it), so the status and its stock
 * commit together or not at all: a death between them cannot leave a
 * cancelled order holding stock.
 */
export interface PreparedInventoryStatusChange {
    /** The order's inventory action once the statements commit. */
    inventoryAction: InventoryAction;
    /** Empty when nothing moves. */
    statements: SQLiteBatchItem[];
    availabilityTransitionVariantIds: string[];
    /** Low-stock alert refresh, once the batch committed; it never throws. */
    afterCommit(): Promise<void>;
    /** The refusal a failed batch means for the merchant (a location short of units), or null. */
    translateError(error: unknown): unknown;
}

/** The batch failed because stock or the order's inventory moved since it was prepared: prepare again. */
export function isOrderInventoryConflictError(error: unknown): boolean {
    return isBatchGuardError(error, ORDER_INVENTORY_CONFLICT)
        || isInventoryReservationConflictError(error)
        || isDuplicateTransitionMovementClaimError(error);
}

type InventoryPhase = {
    operation: InventoryTransitionOperation;
    entries: ReservationEntry[];
    /** A reserve of units an earlier phase of the same batch puts back: they are the order's own, whatever is promised to others (backorders). */
    ownUnits?: true;
    /**
     * A deduct of digital SKUs' units (licence keys, downloads): they leave
     * where those units are, not the shelf the order ships from. The phase is
     * planned per SKU into `source` phases (`planDigitalUnitSources`).
     */
    digitalUnits?: true;
    /**
     * Set by that plan: the location these units leave from (no shelf-coverage
     * check), and each SKU's part when one SKU's quantity is split over
     * locations (0 for its first location: the movement id it always had).
     */
    source?: { location: InventoryLocationRef; parts: ReadonlyMap<string, number> };
    /** A restore of one parcel's units: the location it left from. */
    backTo?: string | null;
};

function unchangedInventory(inventoryAction: InventoryAction): PreparedInventoryStatusChange {
    return {
        inventoryAction,
        statements: [],
        availabilityTransitionVariantIds: [],
        afterCommit: async () => undefined,
        translateError: () => null,
    };
}

const transitionOrderFields = {
    id: orders.id,
    status: orders.status,
    paymentStatus: orders.paymentStatus,
    inventoryAction: orders.inventoryAction,
    inventoryPool: orders.inventoryPool,
    version: orders.version,
    fulfillmentLocationId: orders.fulfillmentLocationId,
    salesChannelId: orders.salesChannelId,
};

async function readTransitionOrder(db: Database, orderId: string): Promise<InventoryTransitionOrder | undefined> {
    return await db
        .select(transitionOrderFields)
        .from(orders)
        .where(eq(orders.id, orderId))
        .get() as InventoryTransitionOrder | undefined;
}

/** One of the order's ledger movements: its replay identity and its ledger-v2 edge. */
type TransitionMovementRow = InventoryLedgerV2Event & {
    orderId: string | null;
    quantity: number;
    ledgerVersion: number | null;
    locationId: string | null;
};

const transitionMovementFields = {
    id: inventoryMovements.id,
    variantId: inventoryMovements.variantId,
    orderId: inventoryMovements.orderId,
    type: inventoryMovements.type,
    quantity: inventoryMovements.quantity,
    ledgerVersion: inventoryMovements.ledgerVersion,
    pool: inventoryMovements.pool,
    reservationGeneration: inventoryMovements.reservationGeneration,
    stockVersionBefore: inventoryMovements.stockVersionBefore,
    stockVersionAfter: inventoryMovements.stockVersionAfter,
    previousStock: inventoryMovements.previousStock,
    newStock: inventoryMovements.newStock,
    stockDelta: inventoryMovements.stockDelta,
    previousReservedStock: inventoryMovements.previousReservedStock,
    newReservedStock: inventoryMovements.newReservedStock,
    reservedStockDelta: inventoryMovements.reservedStockDelta,
    previousPreorderStock: inventoryMovements.previousPreorderStock,
    newPreorderStock: inventoryMovements.newPreorderStock,
    preorderStockDelta: inventoryMovements.preorderStockDelta,
    locationId: inventoryMovements.locationId,
};

const transitionVariantFields = {
    id: productVariants.id,
    stock: productVariants.stock,
    reservedStock: productVariants.reservedStock,
    preorderStock: productVariants.preorderStock,
    stockVersion: productVariants.stockVersion,
    trackInventory: productVariants.trackInventory,
    lowStockThreshold: effectiveLowStockThresholdSql(),
    allowPreorder: productVariants.allowPreorder,
    allowBackorder: productVariants.allowBackorder,
    backorderLimit: productVariants.backorderLimit,
};

/**
 * Everything a status change's stock is prepared from, read in one batch
 * (one consistent snapshot, one D1 call): the order, its lines, their SKUs'
 * counters, every ledger movement of the order (generations, ledger
 * contexts, replayed claims and where deducted units left from all come
 * from it). An order's movements are bounded by its lines and lifecycle, not
 * by the store.
 */
interface TransitionSnapshot {
    order: InventoryTransitionOrder;
    lines: OrderInventoryLine[];
    variants: ReadonlyMap<string, InventoryVariantState>;
    movements: readonly TransitionMovementRow[];
}

async function readTransitionSnapshot(db: Database, orderId: string, allMoneyBack = false): Promise<TransitionSnapshot | undefined> {
    const [orderRows, lineRows, variantRows, movementRows] = await safeBatch(db, [
        db.select(transitionOrderFields).from(orders).where(eq(orders.id, orderId)).limit(1),
        orderInventoryLineQuery(db, orderId, allMoneyBack),
        db.select(transitionVariantFields).from(productVariants).where(sql`${productVariants.id} IN (
            SELECT ${orderItems.variantId} FROM ${orderItems} WHERE ${orderItems.orderId} = ${orderId}
        )`),
        db.select(transitionMovementFields).from(inventoryMovements).where(eq(inventoryMovements.orderId, orderId)),
    ] as const);
    const order = orderRows[0] as InventoryTransitionOrder | undefined;
    if (!order) return undefined;
    return {
        order,
        lines: orderInventoryLinesFrom(lineRows, order),
        variants: new Map((variantRows as InventoryVariantState[]).map((variant) => [variant.id, variant])),
        movements: movementRows as TransitionMovementRow[],
    };
}

/** The deterministic movements an earlier run committed, among the order's movements. */
function committedClaimRows(
    movements: readonly TransitionMovementRow[],
    claims: readonly InventoryTransitionMovementIdentity[],
): TransitionMovementRow[] {
    const ids = new Set(claims.map((claim) => claim.id));
    return movements.filter((movement) => ids.has(movement.id));
}

/** `loadTransitionMovementGeneration` over the order's movements. */
function movementGeneration(
    movements: readonly TransitionMovementRow[],
    variantId: string,
    operation: InventoryTransitionOperation,
): number {
    const types = getTransitionGenerationTypes(operation);
    return movements.filter((movement) => movement.variantId === variantId && types.includes(movement.type)).length;
}

/**
 * Prepares the stock a move to `newStatus` needs (see
 * `PreparedInventoryStatusChange`). Reads only. Idempotent: an order whose
 * inventory already matches the status prepares nothing.
 *
 * Licence keys are stock (a key-delivered SKU's units are its keys): a unit
 * whose key was assigned left with the buyer, and its key never returns to
 * the pool. Restoring a deducted order skips those units; releasing a
 * reserved one consumes them (a deduct) instead of putting them back.
 */
export async function prepareInventoryForStatusChange(
    db: Database,
    orderId: string,
    newStatus: string,
    /** The change comes with a refund of all that was left of the order's money (`unitsKeptBackSql`). */
    allMoneyBack = false,
): Promise<PreparedInventoryStatusChange> {
    const snapshot = await readTransitionSnapshot(db, orderId, allMoneyBack);
    if (!snapshot) return unchangedInventory("none");
    const { lines } = snapshot;

    const currentAction = snapshot.order.inventoryAction as InventoryAction;
    const needsRestore = STOCK_RESTORE_STATUSES.has(newStatus);
    const needsDeduct = STOCK_DEDUCT_STATUSES.has(newStatus);

    if (needsRestore && currentAction === "reserved") {
        return prepareStrictInventoryPhases(db, snapshot, "restored", [
            { operation: "deduct", entries: keyedEntries(lines), digitalUnits: true },
            { operation: "release", entries: unkeyedEntries(lines.map((line) => ({ ...line, entry: { ...line.entry, quantity: line.entry.quantity - (line.digital ? 0 : unitsHandedOver(line)) } }))) },
        ], assignedKeyCount(lines));
    }

    if (needsRestore && currentAction === "deducted") {
        return prepareStrictInventoryPhases(db, snapshot, "restored", [
            { operation: "restore", entries: unitsOutOf(snapshot, unkeyedEntries(lines), (line) => line.digital ? line.keyed : unitsGone(line)) },
        ], assignedKeyCount(lines));
    }

    if (needsDeduct && currentAction === "reserved") {
        return prepareStrictInventoryPhases(db, snapshot, "deducted", [
            { operation: "deduct", entries: unitsBySku(lines.filter((line) => !line.digital), unitsSent) },
            { operation: "deduct", entries: unitsBySku(lines.filter((line) => line.digital), unitsSent), digitalUnits: true },
            { operation: "release", entries: heldBeyond(snapshot, unitsSent) },
        ]);
    }

    if (needsDeduct && currentAction === "deducted") {
        return prepareMissingStock(db, snapshot, [
            { operation: "deduct", entries: unitsBySku(lines.filter((line) => !line.digital), unitsSent) },
            { operation: "deduct", entries: unitsBySku(lines.filter((line) => line.digital), unitsSent), digitalUnits: true },
        ]);
    }

    // Recovery re-reservation: if repaired data or an interrupted compensating workflow leaves an
    // active order with restored inventory, reserve its items again. Public order transitions never
    // leave the terminal cancelled state; this path repairs inventory projection only.
    if (isStockReservableStatus(newStatus) && currentAction === "restored") {
        return prepareInventoryReReservation(db, snapshot);
    }

    return unchangedInventory(currentAction);
}

function keyedEntries(lines: readonly OrderInventoryLine[]): ReservationEntry[] {
    return lines.flatMap((line) => line.keyed > 0 ? [{ ...line.entry, quantity: line.keyed }] : []);
}

function unkeyedEntries(lines: readonly OrderInventoryLine[]): ReservationEntry[] {
    return lines.flatMap((line) => line.entry.quantity > line.keyed
        ? [{ ...line.entry, quantity: line.entry.quantity - line.keyed }]
        : []);
}

/** The deterministic movement ids of one phase (each SKU's split part, when it has one). */
async function transitionIdentities(
    movements: readonly TransitionMovementRow[],
    order: InventoryTransitionOrder,
    operation: InventoryTransitionOperation,
    entries: readonly ReservationEntry[],
    pool: InventoryPoolName,
    parts: ReadonlyMap<string, number> | null,
    claimKey?: string,
): Promise<InventoryTransitionMovementIdentity[]> {
    const identities: InventoryTransitionMovementIdentity[] = [];
    for (const entry of entries) {
        identities.push({
            id: await createTransitionMovementId({
                orderId: order.id,
                variantId: entry.variantId,
                operation,
                pool,
                generation: movementGeneration(movements, entry.variantId, operation),
                part: parts?.get(entry.variantId) ?? 0,
                claimKey,
            }),
            variantId: entry.variantId,
            orderId: order.id,
            type: getTransitionMovementType(operation, pool),
            quantity: operation === "release" ? -entry.quantity : entry.quantity,
        });
    }
    return identities;
}

/**
 * Where restored units go back: each parcel's (or split deduct's) units to
 * the location they left: the one parcel taken back names (`backTo`), else
 * latest first. What an earlier restore put back is
 * no longer out (taken from the same location's latest part first). Units
 * whose location is archived go to the order's, else the default. Digital
 * SKUs cannot be transferred, so returning every unit to one location would
 * strand them.
 */
async function planRestoreSources(
    db: Database,
    order: InventoryTransitionOrder,
    entries: readonly ReservationEntry[],
    pool: InventoryPoolName,
    movements: readonly TransitionMovementRow[],
    backTo: string | null,
): Promise<InventoryPhase[]> {
    const out = new Map(entries.map((entry) => {
        const parts = unitsOut(movements, entry.variantId, pool);
        return [entry.variantId, backTo ? [...parts.filter((part) => part.locationId === backTo), ...parts.filter((part) => part.locationId !== backTo)] : parts];
    }));
    const active = await selectActiveInventoryLocationIds(db, [...new Set([...out.values()].flatMap((parts) =>
        parts.flatMap((part) => part.locationId ? [part.locationId] : [])))]);
    const whole: ReservationEntry[] = [];
    const sources = new Map<string, InventoryPhase & { source: { location: InventoryLocationRef; parts: Map<string, number> } }>();
    let fallback: InventoryLocationRef | null = null;
    for (const entry of entries) {
        const taken = new Map<string, number>();
        let remaining = entry.quantity;
        for (const part of out.get(entry.variantId)!) {
            if (remaining <= 0) break;
            const take = Math.min(remaining, part.quantity);
            let locationId = part.locationId;
            if (!locationId || !active.has(locationId)) {
                fallback ??= await resolveActiveInventoryLocation(db, await resolveRestoreFallbackLocation(db, order.fulfillmentLocationId));
                locationId = fallback.id;
            }
            taken.set(locationId, (taken.get(locationId) ?? 0) + take);
            remaining -= take;
        }
        for (const [index, [locationId, quantity]] of [...taken].entries()) {
            const source = sources.get(locationId)
                ?? { operation: "restore" as const, entries: [], source: { location: { id: locationId, name: locationId }, parts: new Map<string, number>() } };
            source.entries.push({ ...entry, quantity });
            source.source.parts.set(entry.variantId, index);
            sources.set(locationId, source);
        }
        // More restored than the ledger shows out (never, for a status restore): the rest where its generation went.
        if (remaining > 0) whole.push({ ...entry, quantity: remaining });
    }
    return [
        ...(whole.length > 0 ? [{ operation: "restore" as const, entries: whole }] : []),
        ...sources.values(),
    ];
}

/** The parts of a SKU's deducts that no restore put back, latest first. */
function unitsOut(movements: readonly TransitionMovementRow[], variantId: string, pool: InventoryPoolName) {
    const parts: Array<{ locationId: string | null; quantity: number }> = [];
    const own = movements
        .filter((row) => row.variantId === variantId && row.ledgerVersion === 2 && row.pool === pool)
        .sort((left, right) => left.stockVersionAfter - right.stockVersionAfter);
    for (const row of own) {
        if (row.type === "deducted" || row.type === "preorder_deducted") {
            parts.unshift({ locationId: row.locationId, quantity: row.quantity });
        } else if (row.type === "restored") {
            let back = row.quantity;
            for (const part of [...parts.filter((candidate) => candidate.locationId === row.locationId), ...parts]) {
                const take = Math.min(back, part.quantity);
                part.quantity -= take;
                back -= take;
            }
        }
    }
    return parts.filter((part) => part.quantity > 0);
}

/** Where one deduct of digital units leaves from, with each SKU's part of its split. */
type DigitalUnitSource = { location: InventoryLocationRef; entries: ReservationEntry[]; parts: Map<string, number> };

/**
 * Where digital SKUs' units leave from. Their units sit where keys were
 * imported (whichever location was the default then) and cannot be moved, so
 * each SKU is taken from its own active locations in a fixed order: the
 * order's location, the default, then by id, splitting one SKU's quantity
 * over several locations when no single one holds it all. Refuses (a 409)
 * when a SKU's active locations together hold too few units. Reads only.
 */
async function planDigitalUnitSources(
    db: Database,
    order: InventoryTransitionOrder,
    entries: readonly ReservationEntry[],
): Promise<DigitalUnitSource[]> {
    const levels = await db.select({
        locationId: inventoryLevels.locationId,
        variantId: inventoryLevels.variantId,
        onHand: inventoryLevels.onHand,
        name: inventoryLocations.name,
        isDefault: inventoryLocations.isDefault,
    }).from(inventoryLevels)
        .innerJoin(inventoryLocations, eq(inventoryLocations.id, inventoryLevels.locationId))
        .where(and(
            inJsonArray(inventoryLevels.variantId, entries.map((entry) => entry.variantId)),
            // The SKU list drives the read, never a location's whole stock list.
            filterEquals(inventoryLocations.status, "active"),
        ))
        .all();
    const rank = (level: (typeof levels)[number]) =>
        level.locationId === order.fulfillmentLocationId ? 0 : level.isDefault ? 1 : 2;
    const sources = new Map<string, DigitalUnitSource>();
    const short: Array<{ variantId: string; held: number; needed: number }> = [];
    for (const entry of entries) {
        const own = levels
            .filter((level) => level.variantId === entry.variantId && level.onHand > 0)
            .sort((left, right) => rank(left) - rank(right) || left.locationId.localeCompare(right.locationId));
        let remaining = entry.quantity;
        let part = 0;
        for (const level of own) {
            if (remaining <= 0) break;
            const take = Math.min(remaining, level.onHand);
            const source = sources.get(level.locationId)
                ?? { location: { id: level.locationId, name: level.name }, entries: [], parts: new Map<string, number>() };
            source.entries.push({ ...entry, quantity: take });
            source.parts.set(entry.variantId, part);
            sources.set(level.locationId, source);
            remaining -= take;
            part += 1;
        }
        if (remaining > 0) short.push({ variantId: entry.variantId, held: entry.quantity - remaining, needed: entry.quantity });
    }
    if (short.length > 0) {
        const skus = await db.select({ id: productVariants.id, sku: productVariants.sku }).from(productVariants)
            .where(inJsonArray(productVariants.id, short.map((item) => item.variantId))).all();
        const label = (variantId: string) => skus.find((row) => row.id === variantId)?.sku ?? variantId;
        const first = short[0]!;
        throw new InventoryLocationShortfallError(
            `${label(first.variantId)} is a digital product: your locations hold ${first.held} of its units, ${first.needed} needed. Import more keys for it.`,
            { shortfalls: short.map((item) => ({ ...item, sku: label(item.variantId) })) },
        );
    }
    return [...sources.values()];
}

/**
 * The order still has the inventory action this change was prepared from,
 * proven before any movement: a writer that moved it since aborts the batch
 * (prepared again), instead of the final guard accepting its resulting state.
 * So does a new default location, when units leave from the default: their
 * hand-over names the one in force as it is written.
 */
function inventoryActionPrecondition(db: Database, order: InventoryTransitionOrder, defaultLocationId?: string | null): SQLiteBatchItem {
    return buildBatchGuard(db, sql`EXISTS (
        SELECT 1 FROM ${orders}
        WHERE ${orders.id} = ${order.id} AND ${orders.inventoryAction} = ${order.inventoryAction}
    )${defaultLocationId ? sql` AND ${defaultInventoryLocationIdSql()} = ${defaultLocationId}` : sql.empty()}`, ORDER_INVENTORY_CONFLICT);
}

/** The keys handed out for the order's lines when it was read: the split between kept and returned units. */
function assignedKeyCount(lines: readonly OrderInventoryLine[]): number {
    return lines.reduce((total, line) => total + line.assigned, 0);
}

function inventoryChangeGuard(
    db: Database,
    order: InventoryTransitionOrder,
    inventoryAction: InventoryAction,
    movementIds: readonly string[],
    assignedKeys: number | null = null,
): SQLiteBatchItem {
    // A key assigned since the read would change which units come back. The
    // same lines as the read: stock-tracked lines with a SKU.
    const keysUnchanged = assignedKeys === null ? sql`1 = 1` : sql`(
        SELECT count(*) FROM ${digitalLicenceKeys}
        WHERE ${digitalLicenceKeys.orderItemId} IN (
            SELECT ${orderItems.id} FROM ${orderItems}
            WHERE ${orderItems.orderId} = ${order.id}
              AND ${orderItems.variantId} IS NOT NULL
              AND ${orderItems.inventoryTracked} = 1
        )
          AND ${digitalLicenceKeys.status} <> 'available'
    ) = ${assignedKeys}`;
    return buildBatchGuard(db, sql`EXISTS (
        SELECT 1 FROM ${orders}
        WHERE ${orders.id} = ${order.id} AND ${orders.inventoryAction} = ${inventoryAction}
    ) AND (
        SELECT count(*) FROM ${inventoryMovements}
        WHERE ${inJsonArray(inventoryMovements.id, movementIds)}
    ) = ${movementIds.length} AND ${keysUnchanged}`, ORDER_INVENTORY_CONFLICT);
}

async function prepareStrictInventoryPhases(
    db: Database,
    snapshot: TransitionSnapshot,
    inventoryAction: InventoryAction,
    phases: readonly InventoryPhase[],
    assignedKeys: number | null = null,
    /** Names the movements of a move the order makes several times in one status (its hand-overs). */
    claimKey?: string,
): Promise<PreparedInventoryStatusChange> {
    const { order, movements } = snapshot;
    const pool = normalizeInventoryPool(order.inventoryPool);
    const movementStatements: SQLiteBatchItem[] = [];
    const movementIds: string[] = [];
    // Each SKU's counters before the first movement this batch writes, and after its last.
    const initial = new Map<string, InventoryVariantState>();
    const carried = new Map<string, InventoryVariantState>();
    const touched = new Set<string>();
    const replayed = new Set<string>();
    const consumed = new Map<string, number>();
    let deductLocation: InventoryLocationRef | null = null;

    // A digital deduct of the regular pool becomes one phase per location
    // its units leave from; a restore mirrors a deduct that was split.
    // Preorder and backorder deducts move no on-hand units, so their digital
    // lines stay with the order's location, as physical lines do.
    const planned: InventoryPhase[] = [];
    const ledgerLeft = new Map<string, { held: number; out: number }>();
    for (const phase of phases) {
        const merged = mergeTransitionEntriesByVariant(phase.entries, pool);
        const { kept: entries, reserve } = phase.operation === "restore" || phase.operation === "reserve"
            ? { kept: merged, reserve: [] }
            : planHeldEntries(order, phase.operation, merged, pool, movements, ledgerLeft, replayed, snapshot.variants, phase.ownUnits);
        if (reserve.length > 0) planned.push({ operation: "reserve", entries: reserve, ...(phase.ownUnits ? { ownUnits: true as const } : {}) });
        if (entries.length === 0) continue;
        if (phase.operation === "restore") {
            planned.push(...await planRestoreSources(db, order, entries, pool, movements, phase.backTo ?? null));
            continue;
        }
        if (!phase.digitalUnits || phase.operation !== "deduct" || pool !== "regular") {
            planned.push({ operation: phase.operation, entries, ...(phase.ownUnits && phase.operation === "reserve" ? { ownUnits: true as const } : {}) });
            continue;
        }
        // A deduct committed whole before deducts were split (its action flip
        // not): the replay below recognises it under its unsplit identity.
        const unsplit = await transitionIdentities(movements, order, "deduct", entries, pool, null, claimKey);
        if (matchCommittedTransitionMovements(order.id, "deduct", unsplit, entries, committedClaimRows(movements, unsplit))) {
            planned.push({ operation: "deduct", entries });
            continue;
        }
        for (const source of await planDigitalUnitSources(db, order, entries)) {
            planned.push({ operation: "deduct", entries: source.entries, source: { location: source.location, parts: source.parts } });
        }
    }

    for (const phase of planned) {
        const entries = mergeTransitionEntriesByVariant(phase.entries, pool);
        if (entries.length === 0) continue;
        const { operation } = phase;
        const fresh = transitionVariantStatesFrom(
            snapshot.variants,
            order.id,
            operation,
            entries.filter((entry) => !carried.has(entry.variantId)),
        );
        const variants = new Map(entries.map((entry) => [
            entry.variantId,
            carried.get(entry.variantId) ?? fresh.get(entry.variantId)!,
        ]));
        const identities = await transitionIdentities(movements, order, operation, entries, pool, phase.source?.parts ?? null, claimKey);
        for (const entry of entries) touched.add(entry.variantId);
        // An earlier run committed these movements but not the action flip
        // (a ledger written before movements and flip shared one batch):
        // only the flip is left to write.
        if (matchCommittedTransitionMovements(order.id, operation, identities, entries, committedClaimRows(movements, identities))) {
            for (const entry of entries) replayed.add(entry.variantId);
            continue;
        }

        // Where units move: a planned source, else the order's location for a deduct
        // (a restore without one goes back where its generation was deducted).
        const namedLocation = phase.source?.location
            ?? (operation === "deduct" ? await resolveOrderFulfillmentLocation(db, order.fulfillmentLocationId) : null);
        // A shortfall names the order's location; a planned source checked its units already.
        if (namedLocation && operation === "deduct" && !phase.source) deductLocation = namedLocation;
        for (const entry of phase.ownUnits ? [] : entries) {
            // The numbers read do not allow it: no write of anybody else stands in the way, so another try never helps.
            const variant = variants.get(entry.variantId)!;
            const free = unitsAllowed(operation, variant, pool);
            if (free !== null && free < entry.quantity) {
                throw reservationNotOpen(order.id, entry.variantId, free, entry.quantity, operation,
                    operation === "reserve" ? "hold_released" : variant.reservedStock < entry.quantity ? "held_number_wrong" : "stock_missing");
            }
        }
        const claims = await buildTransitionMovementClaims(
            db, order, operation, entries, variants, pool, identities, null, namedLocation, movements, consumed,
        );
        if (namedLocation && operation === "deduct" && pool === "regular" && !phase.source) {
            await assertInventoryLocationCovers(db, namedLocation, entries);
        }
        for (const entry of entries) {
            const before = variants.get(entry.variantId)!;
            if (!initial.has(entry.variantId)) initial.set(entry.variantId, before);
            carried.set(entry.variantId, getTransitionCounterStateAfter(operation, entry.quantity, before, pool));
        }
        movementIds.push(...claims.map((claim) => claim.id));
        movementStatements.push(...transitionWrites(db, claims, operation, pool, phase.ownUnits));
    }

    for (const variantId of replayed) touched.add(variantId);
    const variantIds = [...touched];
    const availabilityTransitionVariantIds = variantIds.filter((variantId) => {
        // The pre-state of a committed replay is no longer reconstructable: purge conservatively.
        if (replayed.has(variantId)) return true;
        const before = initial.get(variantId);
        const after = carried.get(variantId);
        return Boolean(before && after && hasBuyerCapacityTransition(before, after, pool));
    });
    return {
        inventoryAction,
        statements: [
            inventoryActionPrecondition(db, order, order.fulfillmentLocationId ? null : deductLocation?.id),
            ...movementStatements,
            // Buyer state reads the counters this batch just wrote.
            ...(movementStatements.length > 0 ? catalogBuyerStateRefreshStatementsForSkus(db, variantIds) : []),
            ...(order.inventoryAction === inventoryAction ? [] : [buildInventoryActionUpdate(db, order, inventoryAction)]),
            inventoryChangeGuard(db, order, inventoryAction, movementIds, assignedKeys),
        ],
        availabilityTransitionVariantIds,
        afterCommit: () => refreshTransitionLowStock(db, variantIds),
        translateError: (error) => isInventoryLevelShortfallError(error) || isInventoryLocationRequiredError(error)
            ? inventoryLocationErrorFrom(error, deductLocation?.name)
            : null,
    };
}

async function prepareInventoryReReservation(
    db: Database,
    snapshot: TransitionSnapshot,
): Promise<PreparedInventoryStatusChange> {
    const { order } = snapshot;
    const entries = unitsBySku(snapshot.lines, unitsSent).filter((entry) => entry.quantity > 0);
    const statements: SQLiteBatchItem[] = [];
    if (entries.length > 0) {
        const plan = await prepareStockReservationBatch(
            db,
            await buildTransitionReservationBatchItems(db, order, entries, snapshot.movements),
            normalizeInventoryPool(order.inventoryPool),
            { salesChannelId: order.salesChannelId },
        );
        assertInventoryTransitionSucceeded(order.id, "reserve", plan);
        statements.push(...plan.statements);
    }
    return {
        inventoryAction: "reserved",
        statements: [
            inventoryActionPrecondition(db, order),
            ...statements,
            buildInventoryActionUpdate(db, order, "reserved"),
            inventoryChangeGuard(db, order, "reserved", []),
        ],
        // Reactivation is an administrative edge case. The reservation helper
        // does not expose its pre-commit capacity bands, so conservatively
        // invalidate the affected SKUs rather than risk stale availability.
        availabilityTransitionVariantIds: [...new Set(entries.map((entry) => entry.variantId))],
        afterCommit: async () => undefined,
        translateError: () => null,
    };
}

/**
 * Before a courier is booked for what an order still sends: if that will
 * deduct its reserved regular stock, refuse now when the order's fulfilment
 * location lacks the units, so nothing is recorded and the merchant can move
 * stock or change the order's location. The deduct itself re-checks (and the
 * level CHECK aborts) on a race.
 */
export async function assertOrderStockCoverable(db: Database, orderId: string): Promise<void> {
    await prepareInventoryForStatusChange(db, orderId, "shipped");
}

/** Work on an open order's stock that changes no status: it stays `reserved`, whatever units its parcels took. */
export type OpenOrderStock = Pick<PreparedInventoryStatusChange, "statements" | "availabilityTransitionVariantIds" | "afterCommit" | "translateError">;

/**
 * Each hand-over, take-back and refund release advances the order's version
 * once, so the version it was prepared from names its movements. The caller's
 * batch proves that version before these statements.
 */
const openOrderClaimKey = (order: InventoryTransitionOrder) => `open-order:v${order.version}`;

/** A line's units handed over (less those `back` again), or a licence key assigned. */
const unitsHandedOver = (line: OrderInventoryLine, back = 0): number => Math.max(line.digital ? line.keyed : 0, line.handedOver - back);

/** Of them, those that are off the shelf: a return put the others back. */
const unitsGone = (line: OrderInventoryLine, back = 0): number => Math.max(0, unitsHandedOver(line, back) - line.restocked);

/** A line's units still to leave, once `back` of those handed over are back: never one a refund gave the money back for, or that a buyer returned. */
const unitsToLeave = (line: OrderInventoryLine, back = 0): number =>
    Math.max(0, line.entry.quantity - unitsHandedOver(line, back) - line.keptBack);

/** Every unit of a line that is off the shelf once all is sent: gone, or still to leave. */
const unitsSent = (line: OrderInventoryLine): number => unitsGone(line) + unitsToLeave(line);

/** One entry a line, of the units `pick` counts. */
function unitsBySku(lines: readonly OrderInventoryLine[], pick: (line: OrderInventoryLine) => number): ReservationEntry[] {
    return lines.map((line) => ({ ...line.entry, quantity: pick(line) }));
}

/** What the order holds of each SKU beyond the units (`pick`) its lines still take off the shelf. */
function heldBeyond({ order, lines, movements }: TransitionSnapshot, pick: (line: OrderInventoryLine) => number): ReservationEntry[] {
    const pool = normalizeInventoryPool(order.inventoryPool);
    return mergeTransitionEntriesByVariant(unitsBySku(lines, pick), pool).map((taken) => {
        const { held, out } = orderLedgerUnits(movements, order.id, taken.variantId, pool);
        return { ...taken, quantity: held - Math.max(0, taken.quantity - out) };
    }).filter((entry) => entry.quantity > 0);
}

/**
 * `entries` within the units of each SKU that are off the shelf by the
 * order's own ledger, less those that stay out (`stays`): a unit refunded
 * before it left never went. An order older than the ledger keeps its entries.
 */
function unitsOutOf({ order, lines, movements }: TransitionSnapshot, entries: readonly ReservationEntry[], stays: (line: OrderInventoryLine) => number): ReservationEntry[] {
    const pool = normalizeInventoryPool(order.inventoryPool);
    const staying = new Map(mergeTransitionEntriesByVariant(unitsBySku(lines, stays), pool).map((entry) => [entry.variantId, entry.quantity]));
    return mergeTransitionEntriesByVariant([...entries], pool).map((entry) => hasLedger(movements, entry.variantId)
        ? { ...entry, quantity: Math.min(entry.quantity, orderLedgerUnits(movements, order.id, entry.variantId, pool).out - (staying.get(entry.variantId) ?? 0)) }
        : entry).filter((entry) => entry.quantity > 0);
}

/** Whether the ledger tells what the order holds and took of a SKU. */
const hasLedger = (movements: readonly TransitionMovementRow[], variantId: string): boolean =>
    movements.some((movement) => movement.ledgerVersion === 2 && movement.variantId === variantId);

/**
 * The stock of a hand-over that leaves its order open (a part shipment, a
 * pickup still to be paid), for the hand-over's own batch: its units leave
 * the shelf with it, from the order's location, so the shelf and the count
 * agree between two parcels. Digital units leave with their keys instead, at
 * the order's own deduct. An order whose units already left whole takes only
 * what is missing: a unit its refund kept back, sent once that refund failed.
 */
export async function prepareHandOverStock(
    db: Database,
    orderId: string,
    handOver: ReadonlyArray<{ orderItemId: string; quantity: number }>,
    /** The courier has these units already (a booking taken back that it carried all the same). */
    gone = false,
): Promise<OpenOrderStock> {
    const snapshot = await readTransitionSnapshot(db, orderId);
    const action = snapshot?.order.inventoryAction;
    // The units of an order that is over are the store's again, until its courier has them after all.
    if (!snapshot || (action !== "reserved" && action !== "deducted" && !(action === "restored" && isOrderOver(snapshot.order)))) return unchangedInventory("none");
    const leaving = new Map(handOver.map((line) => [line.orderItemId, line.quantity]));
    const physical = snapshot.lines.filter((line) => !line.digital);
    const skus = new Set(physical.filter((line) => leaving.has(line.id)).map((line) => line.entry.variantId));
    // Off the shelf once these have left: they, and the units handed over before that no return put back.
    const out = unitsBySku(physical.filter((line) => skus.has(line.entry.variantId)), (line) => unitsGone(line) + (leaving.get(line.id) ?? 0));
    // An open order takes them from what it holds, and a cancelled one, which holds nothing, from what is free; an
    // order whose units all left already takes only those of them that are not out yet.
    return action !== "deducted"
        ? prepareStrictInventoryPhases(db, snapshot, action, [{ operation: "deduct", entries: out, ...(gone ? { ownUnits: true as const } : {}) }], null, openOrderClaimKey(snapshot.order))
        : prepareMissingStock(db, snapshot, [{ operation: "deduct", entries: out, ...(gone ? { ownUnits: true as const } : {}) }]);
}

/**
 * What an order whose stock already left still has to take off the shelf for
 * `phases`, each entry the units of a SKU that must be out: a unit its refund
 * kept back, sent once that refund failed. Units the order still holds are
 * another writer's to move.
 */
async function prepareMissingStock(db: Database, snapshot: TransitionSnapshot, phases: readonly InventoryPhase[]): Promise<PreparedInventoryStatusChange> {
    const { order, movements } = snapshot;
    const pool = normalizeInventoryPool(order.inventoryPool);
    const missing = phases.map((phase) => ({
        ...phase,
        entries: mergeTransitionEntriesByVariant(phase.entries, pool).filter((entry) => {
            const { held, out } = orderLedgerUnits(movements, order.id, entry.variantId, pool);
            return hasLedger(movements, entry.variantId) && held <= 0 && entry.quantity > out;
        }),
    })).filter((phase) => phase.entries.length > 0);
    return missing.length > 0 ? prepareStrictInventoryPhases(db, snapshot, "deducted", missing, null, openOrderClaimKey(order)) : unchangedInventory("deducted");
}

/**
 * The stock of a hand-over taken back (voided: its parcel returned before
 * delivery, or the courier never took it), for the void's own batch: every
 * unit out that no other hand-over covers goes back where it left, and those
 * still to leave are held for the order again, which is open once more.
 */
export async function prepareTakenBackStock(
    db: Database,
    orderId: string,
    voided: ReadonlyArray<{ orderItemId: string; quantity: number }>,
    /** Where the hand-over's units left from. */
    locationId: string | null,
    /** The status the void's own batch gives the order; the one it has when left out. */
    becomes?: string,
): Promise<OpenOrderStock> {
    const snapshot = await readTransitionSnapshot(db, orderId);
    const status = becomes ?? snapshot?.order.status ?? "";
    // Nothing of a sent or a cancelled order is left to hold: its units only go back on the shelf.
    const staysSent = becomes === "shipped" || becomes === "delivered" || becomes === "returned";
    const holdsNothing = staysSent || becomes === "cancelled";
    // A closed order's stock came back with its return or cancel.
    if (!snapshot || !(isStockReservableStatus(status) || holdsNothing) || !["reserved", "deducted"].includes(snapshot.order.inventoryAction)) {
        return unchangedInventory("none");
    }
    const { order, movements } = snapshot;
    const pool = normalizeInventoryPool(order.inventoryPool);
    const back = new Map(voided.map((line) => [line.orderItemId, line.quantity]));
    const entries = mergeTransitionEntriesByVariant(unitsBySku(snapshot.lines, (line) => unitsGone(line, back.get(line.id))), pool)
        .map((gone) => ({ ...gone, quantity: orderLedgerUnits(movements, order.id, gone.variantId, pool).out - gone.quantity }))
        .filter((entry) => entry.quantity > 0);
    const toLeave = new Map(mergeTransitionEntriesByVariant(unitsBySku(snapshot.lines, (line) => unitsToLeave(line, back.get(line.id))), pool)
        .map((entry) => [entry.variantId, entry.quantity]));
    const again = entries.map((entry) => ({
        ...entry,
        quantity: Math.min(entry.quantity, (toLeave.get(entry.variantId) ?? 0) - Math.max(0, orderLedgerUnits(movements, order.id, entry.variantId, pool).held)),
    })).filter((entry) => entry.quantity > 0);
    return prepareStrictInventoryPhases(db, snapshot, staysSent ? "deducted" : holdsNothing ? "restored" : "reserved", [
        { operation: "restore", entries, backTo: locationId },
        // Nor for a buyer whose money is all back, as the refund itself lets them go (`prepareRefundedRestStock`).
        { operation: "reserve", entries: holdsNothing || order.paymentStatus === "refunded" ? [] : again, ownUnits: true },
    ], assignedKeyCount(snapshot.lines), openOrderClaimKey(order));
}

/**
 * The stock of an order that stays open after a refund, for the refund's own
 * batch: the units it still held and will not send go back on sale. Those are
 * the units a refund names, or, once the order is refunded in full
 * (`refundedInFull`), every unit not sent, since the buyer paid for none of
 * them; staff who send one no refund names all the same take free units
 * (`planHeldEntries`).
 */
export async function prepareRefundedRestStock(db: Database, orderId: string, refundedInFull: boolean): Promise<OpenOrderStock> {
    const snapshot = await readTransitionSnapshot(db, orderId);
    if (snapshot?.order.inventoryAction !== "reserved") return unchangedInventory("none");
    const { order, lines } = snapshot;
    const unsent = heldBeyond(snapshot, refundedInFull ? (line) => unitsGone(line) : unitsSent);
    if (unsent.length === 0) return unchangedInventory("reserved");
    return prepareStrictInventoryPhases(db, snapshot, "reserved", [
        { operation: "deduct", entries: unitsBySku(lines.filter((line) => !line.digital), (line) => unitsGone(line)) },
        { operation: "deduct", entries: unitsBySku(lines.filter((line) => line.digital), (line) => unitsGone(line)), digitalUnits: true },
        { operation: "release", entries: unsent },
    ], assignedKeyCount(lines), openOrderClaimKey(order));
}

/**
 * Apply the correct inventory adjustment when an order's status changes, in
 * one batch of its own (`prepareInventoryForStatusChange`). Commands that
 * change the status itself send the prepared statements with their status
 * CAS instead, so the two cannot come apart.
 *
 * This function is IDEMPOTENT: calling it multiple times with the same
 * transition will only adjust inventory once, because it reads the current
 * `inventoryAction` from the order and only acts if a transition is valid.
 *
 * Returns the new inventoryAction value (or the same one if no-op).
 */
export async function applyInventoryForStatusChange(
    db: Database,
    orderId: string,
    newStatus: string,
): Promise<InventoryAction> {
    const impact = await applyInventoryForStatusChangeWithImpact(db, orderId, newStatus);
    return impact.inventoryAction;
}

export async function applyInventoryForStatusChangeWithImpact(
    db: Database,
    orderId: string,
    newStatus: string,
): Promise<InventoryStatusTransitionImpact> {
    for (let attempt = 0; ; attempt++) {
        const prepared = await prepareInventoryForStatusChange(db, orderId, newStatus);
        const impact = {
            inventoryAction: prepared.inventoryAction,
            availabilityTransitionVariantIds: prepared.availabilityTransitionVariantIds,
        };
        if (prepared.statements.length === 0) return impact;
        try {
            await safeBatch(db, prepared.statements as never);
        } catch (error: unknown) {
            const refusal = prepared.translateError(error);
            if (refusal) throw refusal;
            if (!isOrderInventoryConflictError(error)) throw error;
            if (attempt >= MAX_TRANSITION_RETRIES - 1) {
                throw new ValidationError(
                    `Inventory for order ${orderId} changed ${MAX_TRANSITION_RETRIES} times while it was being updated; try again.`,
                    { orderId, inventoryAction: prepared.inventoryAction },
                );
            }
            await new Promise((resolve) => setTimeout(resolve, BASE_TRANSITION_BACKOFF_MS * Math.pow(2, attempt)));
            continue;
        }
        await prepared.afterCommit();
        return impact;
    }
}
/** Units back in the store, each restock its own movement (`key`), for the caller's own batch. */
export interface PreparedRestock {
    statements: SQLiteBatchItem[];
    /** By key: the movement, and the location it put the units on. */
    moved: ReadonlyMap<string, { movementId: string; locationId: string | null }>;
    availabilityTransitionVariantIds: string[];
    afterCommit(): Promise<void>;
}

/**
 * Prepares putting units of an order back on the shelf they left (`backTo`,
 * else where the order's ledger took them), one movement an entry. A stock
 * that moved since fails the batch (`isOrderInventoryConflictError`): prepare
 * it again.
 */
export async function prepareRestock(
    db: Database,
    orderId: string,
    entries: ReadonlyArray<{ key: string; variantId: string; quantity: number }>,
    options: { claimKey: string; backTo: string | null; createdBy: string | null },
): Promise<PreparedRestock> {
    if (entries.length === 0) return { statements: [], moved: new Map(), availabilityTransitionVariantIds: [], afterCommit: async () => undefined };
    const [order, movements] = await Promise.all([
        readTransitionOrder(db, orderId),
        db.select(transitionMovementFields).from(inventoryMovements).where(eq(inventoryMovements.orderId, orderId)).all() as Promise<TransitionMovementRow[]>,
    ]);
    if (!order) throw new ValidationError(`Order ${orderId} not found`);
    const pool = normalizeInventoryPool(order.inventoryPool);
    const merged = mergeTransitionEntriesByVariant(entries.map(({ variantId, quantity }) => ({ variantId, quantity, pool })), pool);
    const variants = await loadTransitionVariantStates(db, orderId, "restore", merged);
    const before = new Map(variants);
    const active = options.backTo ? (await selectActiveInventoryLocationIds(db, [options.backTo])).has(options.backTo) : false;
    const location = active ? await resolveActiveInventoryLocation(db, options.backTo) : null;
    const contexts = new Map(merged.map(({ variantId }) => [variantId, transitionLedgerContextFrom(
        movements.filter((movement) => movement.variantId === variantId && movement.ledgerVersion === 2 && movement.pool === pool), order.id, variantId, pool, "restore",
    )]));
    const locations = await resolveTransitionLocations(db, order, "restore", contexts, location);
    const claims: InventoryTransitionMovementClaim[] = [];
    const moved = new Map<string, { movementId: string; locationId: string | null }>();
    for (const { key, variantId, quantity } of entries) {
        const entry = { variantId, quantity, pool };
        const [identity] = await transitionIdentities([], order, "restore", [entry], pool, null, `${options.claimKey}:${key}`);
        const claim = transitionClaim(order, "restore", entry, variants.get(variantId)!, pool, identity!, contexts.get(variantId)!.reservationGeneration, locations.get(variantId) ?? null, options.createdBy);
        claims.push(claim);
        moved.set(key, { movementId: claim.id, locationId: claim.locationId });
        variants.set(variantId, getTransitionCounterStateAfter("restore", quantity, variants.get(variantId)!, pool));
    }
    const statements: SQLiteBatchItem[] = [...transitionWrites(db, claims, "restore", pool)];
    const variantIds = merged.map((entry) => entry.variantId);
    const movementIds = [...moved.values()].map(({ movementId }) => movementId);
    statements.push(
        // Buyer state reads the counters this batch just wrote.
        ...catalogBuyerStateRefreshStatementsForSkus(db, variantIds),
        buildBatchGuard(db, sql`(
            SELECT count(*) FROM ${inventoryMovements} WHERE ${inJsonArray(inventoryMovements.id, movementIds)}
        ) = ${movementIds.length}`, ORDER_INVENTORY_CONFLICT),
    );
    return {
        statements,
        moved,
        availabilityTransitionVariantIds: variantIds.filter((variantId) => hasBuyerCapacityTransition(before.get(variantId)!, variants.get(variantId)!, pool)),
        afterCommit: () => refreshTransitionLowStock(db, variantIds),
    };
}

/**
 * Puts units a return receipt brings back on the shelf, with a deterministic
 * movement claim and a stockVersion CAS in one batch: all of it or none.
 * Callers derive `claimKey` from the immutable logical attempt; replaying the
 * same key/order/variant/pool tuple is idempotent, and a different quantity
 * for that tuple fails closed.
 */
export async function applyClaimedInventoryEntryBatchWithImpact(
    db: Database,
    input: ClaimedInventoryEntryBatchInput,
): Promise<ClaimedInventoryEntryBatchImpact> {
    const { orderId, claimKey, operation, pool } = input;
    if (!claimKey.trim()) throw new ValidationError("Inventory claim requires a stable claim key.");
    for (const entry of input.entries) validatePositiveQuantity(entry.quantity);
    const entries = mergeTransitionEntriesByVariant(input.entries, pool);
    if (entries.length === 0) return { movementIds: [], availabilityTransitionVariantIds: [], locationIdByVariant: {} };

    const order = await readTransitionOrder(db, orderId);
    if (!order) throw new ValidationError(`Order ${orderId} not found`);
    const variantIds = entries.map((entry) => entry.variantId);
    const identities = await transitionIdentities([], order, operation, entries, pool, null, claimKey);
    const movementIds = identities.map((identity) => identity.id);
    for (let attempt = 0; ; attempt++) {
        // An earlier run of this claim committed: its answer again. Where the
        // units went may since have been archived, so nothing is resolved anew.
        const committed = await readStockMovementClaims(db, movementIds);
        if (matchCommittedTransitionMovements(orderId, operation, identities, entries, committed)) {
            await refreshTransitionLowStock(db, variantIds);
            return {
                movementIds,
                // The pre-state is no longer reconstructable: purge conservatively.
                availabilityTransitionVariantIds: variantIds,
                locationIdByVariant: Object.fromEntries(committed.map((row) => [row.variantId, row.locationId])),
            };
        }
        const variants = await loadTransitionVariantStates(db, orderId, operation, entries);
        const location = input.locationId ? await resolveActiveInventoryLocation(db, input.locationId) : null;
        const claims = await buildTransitionMovementClaims(
            db, order, operation, entries, variants, pool, identities, input.createdBy ?? null, location,
        );
        try {
            await safeBatch(db, [
                ...transitionWrites(db, claims, operation, pool),
                // Buyer state reads the counters this batch just wrote.
                ...catalogBuyerStateRefreshStatementsForSkus(db, variantIds),
                buildBatchGuard(db, sql`(
                    SELECT count(*) FROM ${inventoryMovements} WHERE ${inJsonArray(inventoryMovements.id, movementIds)}
                ) = ${movementIds.length}`, ORDER_INVENTORY_CONFLICT),
            ] as never);
        } catch (error: unknown) {
            if (isInventoryLocationRequiredError(error)) throw inventoryLocationErrorFrom(error);
            if (!isOrderInventoryConflictError(error)) throw error;
            if (attempt >= MAX_TRANSITION_RETRIES - 1) {
                throw new ConflictError("This item's stock kept changing while the return was received. Try again.", { orderId, variantIds });
            }
            await new Promise((resolve) => setTimeout(resolve, BASE_TRANSITION_BACKOFF_MS * Math.pow(2, attempt)));
            continue;
        }
        await refreshTransitionLowStock(db, variantIds);
        return {
            movementIds,
            availabilityTransitionVariantIds: variantIds.filter((variantId, index) => {
                const before = variants.get(variantId)!;
                return hasBuyerCapacityTransition(before, getTransitionCounterStateAfter(operation, entries[index]!.quantity, before, pool), pool);
            }),
            locationIdByVariant: Object.fromEntries(claims.map((claim) => [claim.variantId, claim.locationId])),
        };
    }
}

/** The order's inventory action flip, a CAS on the action it was read with. */
function buildInventoryActionUpdate(
    db: Database,
    order: InventoryTransitionOrder,
    inventoryAction: InventoryAction,
) {
    return db.update(orders)
        .set({
            inventoryAction,
            updatedAt: sql`unixepoch()`,
        })
        .where(
            and(
                eq(orders.id, order.id),
                eq(orders.inventoryAction, order.inventoryAction),
            ),
        )
        .returning({ id: orders.id });
}

export const ORDER_RERESERVE_CONFLICT = "ORDER_RERESERVE_CONFLICT";

/** The re-reservation of a restored open order, prepared for the caller's own write batch. */
export type PreparedOrderReReservation =
    | { status: "ready"; statements: SQLiteBatchItem[] }
    | { status: "shortfall"; error: string }
    /** The order holds its stock (or is gone): nothing to reserve. */
    | { status: "none" };

/**
 * Reserves a restored open order's stock again and marks it `reserved`, as
 * statements the caller commits in its own batch (a confirmed payment's CAS
 * batch): a guard proving the order is still `restored`, the ledger-v2
 * reservation edges with their stockVersion CAS, then the action flip. So the
 * stock and the money land together or not at all. Reads only; `shortfall`
 * when the order's channel no longer has the units. A lost race fails the
 * batch (the guard or a counter CAS); the caller re-prepares.
 */
export async function prepareOrderReReservation(
    db: Database,
    orderId: string,
): Promise<PreparedOrderReReservation> {
    const order = await db
        .select({
            id: orders.id,
            status: orders.status,
            inventoryAction: orders.inventoryAction,
            inventoryPool: orders.inventoryPool,
            version: orders.version,
            fulfillmentLocationId: orders.fulfillmentLocationId,
            salesChannelId: orders.salesChannelId,
        })
        .from(orders)
        .where(eq(orders.id, orderId))
        .get() as InventoryTransitionOrder | undefined;
    if (!order || order.inventoryAction !== "restored") return { status: "none" };
    const statements: SQLiteBatchItem[] = [buildBatchGuard(
        db,
        sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${order.id} AND ${orders.inventoryAction} = 'restored')`,
        ORDER_RERESERVE_CONFLICT,
    )];
    const entries = unitsBySku(await getOrderInventoryLines(db, order), unitsSent).filter((entry) => entry.quantity > 0);
    if (entries.length > 0) {
        const plan = await prepareStockReservationBatch(
            db,
            await buildTransitionReservationBatchItems(db, order, entries),
            normalizeInventoryPool(order.inventoryPool),
            { salesChannelId: order.salesChannelId },
        );
        if (!plan.success) {
            return { status: "shortfall", error: plan.error ?? "Insufficient stock" };
        }
        statements.push(...plan.statements);
    }
    statements.push(buildInventoryActionUpdate(db, order, "reserved"));
    return { status: "ready", statements };
}

async function buildTransitionReservationBatchItems(
    db: Database,
    order: InventoryTransitionOrder,
    entries: ReservationEntry[],
    /** The order's movements when already read (a status change's snapshot). */
    movements?: readonly TransitionMovementRow[],
): Promise<ReservationBatchItem[]> {
    const pool = normalizeInventoryPool(order.inventoryPool);
    const mergedEntries = mergeTransitionEntriesByVariant(entries, pool);
    return mapWithBoundedConcurrency(mergedEntries, INVENTORY_DB_CONCURRENCY, async (entry) => ({
        variantId: entry.variantId,
        quantity: entry.quantity,
        orderId: order.id,
        movementId: await createTransitionMovementId({
            orderId: order.id,
            variantId: entry.variantId,
            operation: "reserve",
            pool,
            generation: movements
                ? movementGeneration(movements, entry.variantId, "reserve")
                : await loadTransitionMovementGeneration(db, order.id, entry.variantId, "reserve"),
        }),
    }));
}

function mergeTransitionEntriesByVariant(
    entries: ReservationEntry[],
    pool: InventoryPoolName,
): ReservationEntry[] {
    const merged = new Map<string, ReservationEntry>();
    for (const entry of entries) {
        const existing = merged.get(entry.variantId);
        if (existing) {
            existing.quantity += entry.quantity;
        } else {
            merged.set(entry.variantId, {
                variantId: entry.variantId,
                quantity: entry.quantity,
                pool,
            });
        }
    }
    return Array.from(merged.values());
}

async function loadTransitionVariantStates(
    db: Database,
    orderId: string,
    operation: InventoryTransitionOperation,
    entries: ReservationEntry[],
): Promise<Map<string, InventoryVariantState>> {
    const variants = await db.select(transitionVariantFields).from(productVariants)
        .where(inJsonArray(productVariants.id, entries.map((entry) => entry.variantId))).all() as InventoryVariantState[];
    const rows = new Map(variants.map((variant) => [variant.id, variant]));
    return transitionVariantStatesFrom(rows, orderId, operation, entries);
}

/** Each entry's SKU counters from rows already read; a SKU that is gone fails the transition. */
function transitionVariantStatesFrom(
    rows: ReadonlyMap<string, InventoryVariantState>,
    orderId: string,
    operation: InventoryTransitionOperation,
    entries: readonly ReservationEntry[],
): Map<string, InventoryVariantState> {
    const variants = new Map<string, InventoryVariantState>();

    for (const entry of entries) {
        const variant = rows.get(entry.variantId);

        if (!variant) {
            throwInventoryTransitionError(orderId, operation, {
                success: false,
                results: [{
                    success: false,
                    variantId: entry.variantId,
                    previousStock: 0,
                    newStock: 0,
                    error: `Variant ${entry.variantId} not found`,
                }],
                error: `Missing variant: ${entry.variantId}`,
            });
        }

        variants.set(entry.variantId, variant);
    }

    return variants;
}

type InventoryTransitionMovementIdentity = Pick<InventoryTransitionMovementClaim,
    "id" | "variantId" | "orderId" | "type" | "quantity">;

async function buildTransitionMovementClaims(
    db: Database,
    order: InventoryTransitionOrder,
    operation: InventoryTransitionOperation,
    entries: ReservationEntry[],
    variants: Map<string, InventoryVariantState>,
    pool: InventoryPoolName,
    identities: readonly InventoryTransitionMovementIdentity[],
    createdBy: string | null = null,
    namedLocation: InventoryLocationRef | null = null,
    /** The order's movements when already read (a status change's snapshot). */
    movements?: readonly TransitionMovementRow[],
    /** Units of each SKU this batch's earlier phases already release or deduct. */
    consumed: Map<string, number> = new Map(),
): Promise<InventoryTransitionMovementClaim[]> {
    const claims: InventoryTransitionMovementClaim[] = [];
    const contexts = new Map<string, TransitionLedgerContext>();
    for (const entry of entries) {
        contexts.set(entry.variantId, movements
            ? transitionLedgerContextFrom(
                movements.filter((movement) => movement.variantId === entry.variantId
                    && movement.ledgerVersion === 2
                    && movement.pool === pool),
                order.id,
                entry.variantId,
                pool,
                operation,
            )
            : await loadTransitionLedgerContext(db, order.id, entry.variantId, pool, operation));
    }
    const locationIdByVariant = await resolveTransitionLocations(
        db,
        order,
        operation,
        contexts,
        namedLocation,
    );
    for (const entry of entries) {
        const variant = variants.get(entry.variantId)!;
        const { reservationGeneration, held } = contexts.get(entry.variantId)!;
        if (operation === "reserve") {
            consumed.set(entry.variantId, (consumed.get(entry.variantId) ?? 0) - entry.quantity);
        } else if (operation !== "restore") {
            // Only units the order's own ledger still holds: never another order's hold.
            const open = held - (consumed.get(entry.variantId) ?? 0);
            if (open < entry.quantity) throw reservationNotOpen(order.id, entry.variantId, open, entry.quantity, operation);
            consumed.set(entry.variantId, (consumed.get(entry.variantId) ?? 0) + entry.quantity);
        }
        claims.push(transitionClaim(order, operation, entry, variant, pool, identities[claims.length]!, reservationGeneration, locationIdByVariant.get(entry.variantId) ?? null, createdBy));
    }
    return claims;
}

/** One movement: its identity, and the counters of its SKU before and after it. */
function transitionClaim(
    order: InventoryTransitionOrder,
    operation: InventoryTransitionOperation,
    entry: ReservationEntry,
    variant: InventoryVariantState,
    pool: InventoryPoolName,
    identity: InventoryTransitionMovementIdentity,
    reservationGeneration: number | null,
    locationId: string | null,
    createdBy: string | null,
): InventoryTransitionMovementClaim {
    return {
        ...identity,
        notes: getTransitionMovementNotes(order.id, operation, entry.quantity),
        createdBy,
        locationId,
        ...buildInventoryLedgerV2Edge({
            pool,
            reservationGeneration,
            before: {
                stock: variant.stock,
                reservedStock: variant.reservedStock,
                preorderStock: variant.preorderStock,
                stockVersion: variant.stockVersion,
            },
            after: getTransitionCounterStateAfter(operation, entry.quantity, variant, pool),
        }),
    };
}

/**
 * Where each SKU's units move: a deduct leaves from the order's location, or
 * from its phase's planned source (digital units, `planDigitalUnitSources`);
 * a restore goes to the named location, else back to where its generation
 * was last deducted from (one location even when a digital deduct was split;
 * the order's location, else the default, when that one is archived or
 * unknown); a reserve or release moves no units.
 */
async function resolveTransitionLocations(
    db: Database,
    order: InventoryTransitionOrder,
    operation: InventoryTransitionOperation,
    contexts: ReadonlyMap<string, TransitionLedgerContext>,
    namedLocation: InventoryLocationRef | null,
): Promise<Map<string, string | null>> {
    const locations = new Map<string, string | null>();
    if (operation === "release" || operation === "reserve") {
        for (const variantId of contexts.keys()) locations.set(variantId, null);
        return locations;
    }
    if (namedLocation) {
        for (const variantId of contexts.keys()) locations.set(variantId, namedLocation.id);
        return locations;
    }
    if (operation === "deduct") {
        const location = await resolveOrderFulfillmentLocation(db, order.fulfillmentLocationId);
        for (const variantId of contexts.keys()) locations.set(variantId, location.id);
        return locations;
    }
    const deducted = [...contexts.values()].flatMap((context) =>
        context.deductLocationId ? [context.deductLocationId] : []);
    const active = await selectActiveInventoryLocationIds(db, deducted);
    let fallback: string | null = null;
    for (const [variantId, context] of contexts) {
        if (context.deductLocationId && active.has(context.deductLocationId)) {
            locations.set(variantId, context.deductLocationId);
            continue;
        }
        fallback ??= await resolveRestoreFallbackLocation(db, order.fulfillmentLocationId);
        locations.set(variantId, fallback);
    }
    return locations;
}

/** The order's location when it is still active, else the default. */
async function resolveRestoreFallbackLocation(
    db: Database,
    fulfillmentLocationId: string | null,
): Promise<string> {
    if (fulfillmentLocationId) {
        const active = await selectActiveInventoryLocationIds(db, [fulfillmentLocationId]);
        if (active.has(fulfillmentLocationId)) return fulfillmentLocationId;
    }
    return (await resolveActiveInventoryLocation(db, null)).id;
}

const claimInteger = (key: string): SQL => sql.raw(`CAST(json_extract(transition_claim.value, '$.${key}') AS INTEGER)`);
const claimText = (key: string): SQL => sql.raw(`CAST(json_extract(transition_claim.value, '$.${key}') AS TEXT)`);
/** The SKU as a claim's own row reads it: qualified, beside the claim's columns. */
const movingVariant = {
    id: sql.raw('"product_variants"."id"'),
    stock: sql.raw('"product_variants"."stock"'),
    reservedStock: sql.raw('"product_variants"."reserved_stock"'),
    preorderStock: sql.raw('"product_variants"."preorder_stock"'),
    stockVersion: sql.raw('"product_variants"."stock_version"'),
};

/**
 * The movements of one operation and the counters after them: two statements
 * whatever the number of SKUs, each over one bound JSON list. A SKU may move
 * several times in a row (one movement a return line): `base` is its version
 * before the first, and its counter moves once, by all of them. Inside the
 * batch the counters move exactly when their movements' version read did.
 */
function transitionWrites(
    db: Database,
    claims: readonly InventoryTransitionMovementClaim[],
    operation: InventoryTransitionOperation,
    pool: InventoryPoolName,
    ownUnits = false,
): SQLiteBatchItem[] {
    if (claims.length === 0) return [];
    const allowed = (units: SQL) => ownUnits ? sql`` : transitionCounterGuard(operation, units, pool);
    const base = new Map<string, { version: number; units: number; moves: number }>();
    for (const claim of claims) {
        const seen = base.get(claim.variantId);
        const units = Math.abs(claim.quantity);
        base.set(claim.variantId, seen ? { ...seen, units: seen.units + units, moves: seen.moves + 1 } : { version: claim.stockVersionBefore, units, moves: 1 });
    }
    const movements = JSON.stringify(claims.map((claim) => ({
        m: claim.id, v: claim.variantId, o: claim.orderId, t: claim.type, q: claim.quantity, n: claim.notes, by: claim.createdBy, l: claim.locationId,
        g: claim.reservationGeneration, ver: base.get(claim.variantId)!.version, all: base.get(claim.variantId)!.units,
        ps: claim.previousStock, ns: claim.newStock, svb: claim.stockVersionBefore, sva: claim.stockVersionAfter, sd: claim.stockDelta,
        prs: claim.previousReservedStock, nrs: claim.newReservedStock, rsd: claim.reservedStockDelta,
        pps: claim.previousPreorderStock, nps: claim.newPreorderStock, psd: claim.preorderStockDelta,
    })));
    const counters = JSON.stringify([...base].map(([v, { version, units, moves }]) => ({ v, ver: version, q: units, c: moves })));
    // Only units the order's own ledger still holds: never another order's hold.
    const holds = operation === "restore" || operation === "reserve"
        ? sql``
        : orderHoldCoversSql({ orderId: claimText("o"), variantId: movingVariant.id, pool, quantity: claimInteger("all") });
    return [
        db.insert(inventoryMovements).select(sql`
            SELECT
                ${claimText("m")},
                ${movingVariant.id},
                ${claimText("o")},
                ${claimText("t")},
                ${claimInteger("q")},
                ${claimInteger("ps")},
                ${claimInteger("ns")},
                ${claimText("n")},
                ${claimText("by")},
                2,
                ${pool},
                ${claimInteger("g")},
                ${claimInteger("svb")},
                ${claimInteger("sva")},
                ${claimInteger("sd")},
                ${claimInteger("prs")},
                ${claimInteger("nrs")},
                ${claimInteger("rsd")},
                ${claimInteger("pps")},
                ${claimInteger("nps")},
                ${claimInteger("psd")},
                unixepoch(),
                ${claimText("l")}
            FROM json_each(${movements}) AS transition_claim
            CROSS JOIN ${productVariants}
            WHERE ${movingVariant.id} = ${claimText("v")}
              AND ${movingVariant.stockVersion} = ${claimInteger("ver")}
              ${allowed(claimInteger("all"))}
              ${holds}
              ${ledgerVersionKeyRead(claimInteger("sva"))}
        `).returning({ id: inventoryMovements.id }) as SQLiteBatchItem,
        db.update(productVariants)
            .set(getTransitionVariantUpdateSet(operation, sql`moving.units`, pool, sql`moving.moves`))
            .from(sql`(
                SELECT ${claimText("v")} AS variant_id, ${claimInteger("ver")} AS version, ${claimInteger("q")} AS units, ${claimInteger("c")} AS moves
                FROM json_each(${counters}) AS transition_claim
            ) AS moving`)
            .where(sql`${movingVariant.id} = moving.variant_id AND ${movingVariant.stockVersion} = moving.version ${allowed(sql`moving.units`)}`)
            .returning({ id: productVariants.id }) as SQLiteBatchItem,
    ];
}

/** How many units the counters allow the operation, as `transitionCounterGuard` asks in the write; null when any. */
function unitsAllowed(operation: InventoryTransitionOperation, variant: InventoryVariantState, pool: InventoryPoolName): number | null {
    if (operation === "restore" || (operation === "reserve" && pool === "backorder")) return null;
    if (operation === "reserve") return pool === "preorder" ? variant.preorderStock : variant.stock - variant.reservedStock;
    return operation === "deduct" && pool === "regular" ? Math.min(variant.reservedStock, variant.stock) : variant.reservedStock;
}

/** The counters must still allow the operation. */
function transitionCounterGuard(operation: InventoryTransitionOperation, units: SQL, pool: InventoryPoolName): SQL {
    if (operation === "restore" || (operation === "reserve" && pool === "backorder")) return sql``;
    if (operation === "reserve") {
        return pool === "preorder"
            ? sql`AND ${movingVariant.preorderStock} >= ${units}`
            : sql`AND ${movingVariant.stock} - ${movingVariant.reservedStock} >= ${units}`;
    }
    return operation === "deduct" && pool === "regular"
        ? sql`AND ${movingVariant.reservedStock} >= ${units} AND ${movingVariant.stock} >= ${units}`
        : sql`AND ${movingVariant.reservedStock} >= ${units}`;
}

function getTransitionVariantUpdateSet(
    operation: InventoryTransitionOperation,
    quantity: SQL,
    pool: InventoryPoolName,
    moves: SQL,
) {
    const versionBump = {
        stockVersion: sql`${productVariants.stockVersion} + ${moves}`,
        updatedAt: sql`unixepoch()`,
    };

    if (operation === "reserve") {
        return {
            reservedStock: sql`${productVariants.reservedStock} + ${quantity}`,
            ...(pool === "preorder" ? { preorderStock: sql`${productVariants.preorderStock} - ${quantity}` } : {}),
            ...versionBump,
        };
    }

    if (operation === "deduct") {
        return pool === "regular"
            ? {
                stock: sql`MAX(0, ${productVariants.stock} - ${quantity})`,
                reservedStock: sql`MAX(0, ${productVariants.reservedStock} - ${quantity})`,
                ...versionBump,
            }
            : {
                reservedStock: sql`MAX(0, ${productVariants.reservedStock} - ${quantity})`,
                ...versionBump,
            };
    }

    if (operation === "release") {
        return {
            reservedStock: sql`MAX(0, ${productVariants.reservedStock} - ${quantity})`,
            ...(pool === "preorder"
                ? { preorderStock: sql`${productVariants.preorderStock} + ${quantity}` }
                : {}),
            ...versionBump,
        };
    }

    return pool === "regular"
        ? {
            stock: sql`${productVariants.stock} + ${quantity}`,
            ...versionBump,
        }
        : pool === "preorder"
            ? {
                preorderStock: sql`${productVariants.preorderStock} + ${quantity}`,
                ...versionBump,
            }
            : versionBump;
}

function getTransitionCounterStateAfter(
    operation: InventoryTransitionOperation,
    quantity: number,
    variant: InventoryVariantState,
    pool: InventoryPoolName,
): InventoryVariantState {
    if (operation === "deduct") {
        return pool === "regular"
            ? {
                ...variant,
                stock: variant.stock - quantity,
                reservedStock: variant.reservedStock - quantity,
                stockVersion: variant.stockVersion + 1,
            }
            : {
                ...variant,
                reservedStock: variant.reservedStock - quantity,
                stockVersion: variant.stockVersion + 1,
            };
    }

    if (operation === "release") {
        return {
            ...variant,
            reservedStock: variant.reservedStock - quantity,
            preorderStock: pool === "preorder"
                ? variant.preorderStock + quantity
                : variant.preorderStock,
            stockVersion: variant.stockVersion + 1,
        };
    }

    if (operation === "restore") {
        if (pool === "regular") {
            return { ...variant, stock: variant.stock + quantity, stockVersion: variant.stockVersion + 1 };
        }
        if (pool === "preorder") {
            return {
                ...variant,
                preorderStock: variant.preorderStock + quantity,
                stockVersion: variant.stockVersion + 1,
            };
        }
        return { ...variant, stockVersion: variant.stockVersion + 1 };
    }

    return {
        ...variant,
        reservedStock: variant.reservedStock + quantity,
        preorderStock: pool === "preorder" ? variant.preorderStock - quantity : variant.preorderStock,
        stockVersion: variant.stockVersion + 1,
    };
}

type TransitionLedgerContext = {
    reservationGeneration: number;
    /** Units the order still holds reserved for the SKU in its pool, by its own ledger. */
    held: number;
    /** Restore only: where the restored generation's units were deducted from. */
    deductLocationId: string | null;
};

async function loadTransitionLedgerContext(
    db: Database,
    orderId: string,
    variantId: string,
    pool: InventoryPoolName,
    operation: InventoryTransitionOperation,
): Promise<TransitionLedgerContext> {
    // The ledger edge alone: a replay is matched elsewhere, by id.
    const { quantity: _quantity, ...ledgerFields } = transitionMovementFields;
    const rows = await db
        .select(ledgerFields)
        .from(inventoryMovements)
        .where(and(
            eq(inventoryMovements.orderId, orderId),
            eq(inventoryMovements.variantId, variantId),
            eq(inventoryMovements.ledgerVersion, 2),
            eq(inventoryMovements.pool, pool),
        ))
        .all() as TransitionMovementRow[];
    return transitionLedgerContextFrom(rows, orderId, variantId, pool, operation);
}

/** The ledger context from the SKU's ledger-v2 movements of the order in its pool. */
function transitionLedgerContextFrom(
    rows: readonly TransitionMovementRow[],
    orderId: string,
    variantId: string,
    pool: InventoryPoolName,
    operation: InventoryTransitionOperation,
): TransitionLedgerContext {
    const v2Rows = rows.filter((row) => row.ledgerVersion === 2);
    if (v2Rows.length > 0) {
        const events = v2Rows as Array<InventoryLedgerV2Event & { locationId: string | null }>;
        if (operation === "restore") {
            const deducts = events.filter((event) =>
                event.reservationGeneration != null &&
                (
                    event.type === "deducted"
                    || event.type === "preorder_deducted"
                ));
            const restoredGeneration = deducts
                .reduce((maximum, event) => Math.max(maximum, event.reservationGeneration ?? 0), 0);
            if (restoredGeneration > 0) {
                // The latest deduct of that generation names where its units left from.
                const deduct = deducts
                    .filter((event) => event.reservationGeneration === restoredGeneration)
                    .reduce<(typeof deducts)[number] | null>((latest, event) =>
                        !latest || (event.stockVersionAfter ?? 0) > (latest.stockVersionAfter ?? 0) ? event : latest, null);
                return {
                    reservationGeneration: restoredGeneration,
                    held: 0,
                    deductLocationId: deduct?.locationId ?? null,
                };
            }
        }

        const balances = getReservationGenerationBalances(events, { orderId, variantId, pool });
        return {
            reservationGeneration: getActiveReservationGeneration(balances)
                ?? balances.at(-1)?.generation
                ?? 1,
            // A restore puts back deducted units: it takes nothing from the hold.
            held: operation === "restore" ? 0 : getOrderHeldUnits(events, { orderId, variantId, pool }),
            deductLocationId: null,
        };
    }

    return { reservationGeneration: 1, held: 0, deductLocationId: null };
}

function getTransitionMovementType(
    operation: InventoryTransitionOperation,
    pool: InventoryPoolName,
): InventoryTransitionMovementClaim["type"] {
    if (operation === "deduct") return pool === "preorder" ? "preorder_deducted" : "deducted";
    if (operation === "release") return "released";
    if (operation === "reserve") return pool === "preorder" ? "preorder_reserved" : "reserved";
    return "restored";
}

function getTransitionMovementNotes(
    orderId: string,
    operation: InventoryTransitionOperation,
    quantity: number,
): string {
    if (operation === "deduct") {
        return `Stock deducted on order status transition for order ${orderId}`;
    }
    if (operation === "release") {
        return `Released ${quantity} reserved units on order status transition for order ${orderId}`;
    }
    if (operation === "restore") {
        return `Restored ${quantity} deducted units on order status transition for order ${orderId}`;
    }
    return `Reserved ${quantity} units on order status transition for order ${orderId}`;
}

async function createTransitionMovementId(input: {
    orderId: string;
    variantId: string;
    operation: InventoryTransitionOperation;
    pool: InventoryPoolName;
    generation: number;
    claimKey?: string;
    /** A later location of one SKU's split digital deduct (0, the first, keeps the id it always had). */
    part?: number;
}): Promise<string> {
    const namespace = input.claimKey
        ? ["order-inventory-entry:v1", input.claimKey]
        : ["order-inventory-transition:v1"];
    const payload = [
        ...namespace,
        input.orderId,
        input.variantId,
        input.operation,
        input.pool,
        // Explicit claims are already uniquely namespaced by their stable key.
        // Omitting the observed movement count keeps them replay-stable after
        // the first successful write. Status-driven transitions still need a
        // generation so a later legitimate lifecycle cycle gets a new edge.
        ...(input.claimKey ? [] : [String(input.generation)]),
        ...(input.part ? [`part:${input.part}`] : []),
    ].join("\0");
    const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(payload),
    );
    const hex = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
    ).join("");
    return `transition:${hex}`;
}

async function loadTransitionMovementGeneration(
    db: Database,
    orderId: string,
    variantId: string,
    operation: InventoryTransitionOperation,
): Promise<number> {
    const result = await db
        .select({ count: sql<number>`COUNT(*)` })
        .from(inventoryMovements)
        .where(
            and(
                eq(inventoryMovements.orderId, orderId),
                eq(inventoryMovements.variantId, variantId),
                inArray(inventoryMovements.type, getTransitionGenerationTypes(operation)),
            ),
        )
        .get();

    return result?.count ?? 0;
}

function getTransitionGenerationTypes(operation: InventoryTransitionOperation): string[] {
    if (operation === "release") return ["reserved", "preorder_reserved"];
    if (operation === "restore") return ["deducted", "preorder_deducted"];
    return ["released", "restored"];
}

function isDuplicateTransitionMovementClaimError(err: unknown): boolean {
    return isDatabaseError(err, "unique", INVENTORY_MOVEMENT_ID_UNIQUE);
}

/**
 * Whether an earlier run committed these deterministic movements (`existingRows`,
 * the ledger rows with their ids): false when none did; true when they match;
 * a claim whose row says otherwise fails for manual reconciliation.
 */
function matchCommittedTransitionMovements(
    orderId: string,
    operation: InventoryTransitionOperation,
    movementClaims: readonly InventoryTransitionMovementIdentity[],
    entries: ReservationEntry[],
    existingRows: ReadonlyArray<Pick<TransitionMovementRow, "id" | "variantId" | "orderId" | "type" | "quantity">>,
): boolean {
    if (existingRows.length === 0) return false;
    const existingById = new Map(existingRows.map((row) => [row.id, row]));
    const mismatched = movementClaims.find((claim) => {
        const row = existingById.get(claim.id);
        return !row ||
            row.variantId !== claim.variantId ||
            row.orderId !== claim.orderId ||
            row.type !== claim.type ||
            row.quantity !== claim.quantity;
    });

    if (mismatched) {
        throwInventoryTransitionError(orderId, operation, {
            success: false,
            results: entries.map((entry) => ({
                success: false,
                variantId: entry.variantId,
                previousStock: 0,
                newStock: 0,
                error: "Inventory transition claim mismatch requires manual inventory reconciliation",
            })),
            error: "Inventory transition claim mismatch requires manual inventory reconciliation",
        });
    }

    return true;
}

/** The touched SKUs' low-stock alerts, in one read and at most one write batch; never throws. */
async function refreshTransitionLowStock(db: Database, variantIds: readonly string[]): Promise<void> {
    try {
        await refreshLowStockAlerts(db, variantIds);
    } catch (error: unknown) {
        // The stock and its ledger already committed; an alert refresh
        // failure must not report the status change as failed.
        console.error(
            `[inventory/transition] Low-stock alert refresh failed for ${variantIds.length} SKU(s):`,
            error instanceof Error ? error.message : String(error),
        );
    }
}

type OrderInventoryLine = {
    id: string;
    entry: ReservationEntry;
    /** Units the fulfilment ledger says left the store. */
    handedOver: number;
    /** Units whose licence key was handed to the buyer: their keys never return to the pool. */
    keyed: number;
    /** Units that must not be handed over (`units-left.ts`). */
    keptBack: number;
    /** Of those handed over, the units a return put back on the shelf. */
    restocked: number;
    /** The line's assigned keys as read (before capping at its quantity). */
    assigned: number;
    /** A digital SKU's line (licence keys, downloads): its units are not on a shipping shelf. */
    digital: boolean;
};

/** The order's stock-tracked lines, each with the units its assigned licence keys took. */
async function getOrderInventoryLines(
    db: Database,
    order: InventoryTransitionOrder,
): Promise<OrderInventoryLine[]> {
    return orderInventoryLinesFrom(await orderInventoryLineQuery(db, order.id).all(), order);
}

function orderInventoryLineQuery(db: Database, orderId: string, allMoneyBack = false) {
    return db
        .select({
            id: orderItems.id,
            variantId: orderItems.variantId,
            quantity: orderItems.quantity,
            fulfilledQuantity: orderItems.fulfilledQuantity,
            inventoryTracked: orderItems.inventoryTracked,
            keptBack: unitsKeptBackSql(allMoneyBack),
            restocked: restockedUnitsSql(qualifiedColumn(orderItems.id)),
            // The outer line named in full: a bare "id" here is the key's own.
            keyed: sql<number>`(SELECT count(*) FROM ${digitalLicenceKeys}
                WHERE ${digitalLicenceKeys.orderItemId} = ${sql.raw('"order_items"."id"')}
                  AND ${digitalLicenceKeys.status} <> 'available')`,
            digital: sql<number>`(SELECT ${productVariants.fulfillmentKind} = 'digital' FROM ${productVariants}
                WHERE ${productVariants.id} = ${sql.raw('"order_items"."variant_id"')})`,
        })
        .from(orderItems)
        .where(eq(orderItems.orderId, orderId));
}

function orderInventoryLinesFrom(
    items: Awaited<ReturnType<ReturnType<typeof orderInventoryLineQuery>["all"]>>,
    order: InventoryTransitionOrder,
): OrderInventoryLine[] {
    const pool = normalizeInventoryPool(order.inventoryPool);
    return items
        .filter((item) => item.variantId !== null && item.inventoryTracked)
        .map((item) => {
            const assigned = Math.max(0, Number(item.keyed) || 0);
            return {
                id: item.id,
                entry: { variantId: item.variantId as string, quantity: item.quantity, pool },
                handedOver: item.fulfilledQuantity,
                keptBack: item.keptBack,
                restocked: item.restocked,
                keyed: Math.min(item.quantity, assigned),
                assigned,
                digital: Number(item.digital) === 1,
            };
        });
}

function normalizeInventoryPool(inventoryPool: string): InventoryPoolName {
    return (inventoryPool ?? InventoryPool.REGULAR) as InventoryPoolName;
}

function assertInventoryTransitionSucceeded(
    orderId: string,
    operation: InventoryTransitionOperation,
    result: InventoryTransitionResult,
): void {
    if (result.success) return;
    throwInventoryTransitionError(orderId, operation, result);
}

function throwInventoryTransitionError(
    orderId: string,
    operation: InventoryTransitionOperation,
    result: InventoryTransitionResult,
): never {
    const failedResults = result.results.filter((entry) => !entry.success);
    const failedVariants = failedResults.map((entry) => ({
        variantId: entry.variantId,
        error: entry.error ?? "Inventory operation failed",
    }));
    const reason = result.error ?? failedVariants[0]?.error ?? "Inventory operation failed";

    throw new ValidationError(
        `Inventory ${operation} failed for order ${orderId}: ${reason}`,
        {
            orderId,
            operation,
            failedVariants,
        },
    );
}
