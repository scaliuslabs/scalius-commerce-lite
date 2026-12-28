// Courier booking reconciliation, including bookings whose provider outcome is unknown.
import type { Database } from "@scalius/database/client";
import {
    orders,
    deliveryShipments,
    OrderStatus,
    ShipmentStatus,
} from "@scalius/database/schema";
import {
  applyCourierReport,
  type BookedParcel,
  courierFor,
  type CourierProvidersSource,
  lookupShipmentByMerchantOrderId,
  COURIER_REPORT_HELD,
  courierReportLine,
  ORDER_SYNC_FAILED,
  paperRow,
  type ParcelPaper,
  parcelWhereabouts,
  PROVIDER_OUTCOME_UNKNOWN,
  shipmentMove,
  storePaper,
  takeKeptWords,
  waitingParcel,
  type PassedState,
} from "../delivery";
import { courierReportLanding, isCourierShipmentStatus } from "@scalius/shared/shipment-state";
import { isOrderOver } from "@scalius/shared/order-due";
import { isOrderInventoryConflictError } from "../inventory";
import type { CourierShipmentStatus } from "@scalius/shared/plugins/providers";
import {
  assertNoActivePaymentSessionAttempt,
  assertNoRefundLocksOrder,
  expiredShipmentClaimCondition,
  isShipmentClaimHeld,
  isShipmentClaimLeaseLive,
  noActivePaymentSessionAttemptForOrderIdCondition,
  noRefundLocksOrderForIdCondition,
  parcelUnpaidForSql,
  requeueShipmentClaimParkedPaymentEvents,
  validateTransition,
  writeOrderRows,
} from "../order-kernel";
import { sql, eq, and, type SQL } from "drizzle-orm";
import { AppError, ForbiddenError, NotFoundError, ValidationError, ConflictError } from "@scalius/core/errors";
import {
  type OrderShipmentReconciliationResult,
  reconcileInventoryForStatus,
  type UnknownShipmentResolutionInput,
  type UnknownShipmentResolutionResult,
} from "../orders";
import { parseShipmentMetadata, clearShipmentClaim } from "./shared";
import { commitCourierBooking, recordCourierBookingFulfilment, syncCourierFulfilmentFromShipment } from "./ledger";
import { followParcel } from "./parcel-cancel";
import { giveOrderItsLifeBack, readClosedOrderQuestion, saysBuyerHasIt } from "./order-lives-again";
import { takeParcelBack } from "./parcel-back";
import { askWhereUnitsAre, readCarried } from "./parcel-units";
import { resolveExpiredShipmentClaim } from "./bulk";

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
    const value = record?.[key];
    return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cleanShipmentRecoveryMetadataObject(metadata: Record<string, unknown>): Record<string, unknown> {
    const next = { ...metadata };
    delete next.reconciliation;
    delete next.orderStatusSync;
    delete next.waitingParcel;
    return next;
}

function cleanShipmentRecoveryMetadata(metadata: Record<string, unknown>): string | null {
    const next = cleanShipmentRecoveryMetadataObject(metadata);
    return Object.keys(next).length > 0 ? JSON.stringify(next) : null;
}

/** The state a courier's word leaves a parcel in: only staff say that one is back (`takeParcelBack`). */
const saidOf = (status: CourierShipmentStatus): CourierShipmentStatus => status === ShipmentStatus.RETURNED ? ShipmentStatus.RETURNING : status;

/**
 * The courier state a held shipment is restored to: the first courier state
 * its recorded facts name (the provider status it was held with, the
 * booking's own words), else `pending`. Only a state of the courier port's
 * list is ever restored: a courier's raw word or a recovery reason is not one.
 */
function safeFinalizedShipmentStatus(
    shipment: { rawStatus?: string | null },
    metadata: Record<string, unknown>,
): { status: CourierShipmentStatus; hasExplicitProviderState: boolean } {
    const reconciliation = asRecord(metadata.reconciliation);
    const explicitStatus = [
        stringField(asRecord(metadata.waitingParcel), "status"),
        stringField(reconciliation, "providerStatus"),
        stringField(metadata, "order_status"),
        stringField(metadata, "status"),
    ].find(isCourierShipmentStatus);
    if (explicitStatus) return { status: saidOf(explicitStatus), hasExplicitProviderState: true };

    // A held row's raw status is usually its recovery reason, never a state; a reason that happens to end like one is skipped.
    const rawStatus = shipment.rawStatus?.trim();
    if (isCourierShipmentStatus(rawStatus) && !rawStatus.endsWith("_failed")) {
        return { status: saidOf(rawStatus), hasExplicitProviderState: true };
    }

    return { status: ShipmentStatus.PENDING, hasExplicitProviderState: false };
}

type UnknownShipmentResolutionEvidence = {
    operationKey: string;
    method: "provider_lookup" | "merchant_attestation";
    outcome: "confirmed_existing" | "confirmed_not_created" | "confirmed_cancelled";
    evidenceSource: "provider_api_invoice_lookup" | "courier_portal" | "courier_support";
    evidenceNote?: string;
    actorId: string | null;
    confirmedAt: string;
};

function getUnknownShipmentResolutionEvidence(
    metadata: Record<string, unknown>,
): UnknownShipmentResolutionEvidence | null {
    const value = asRecord(metadata.unknownOutcomeResolution);
    const operationKey = stringField(value, "operationKey");
    const method = stringField(value, "method");
    const outcome = stringField(value, "outcome");
    const evidenceSource = stringField(value, "evidenceSource");
    const confirmedAt = stringField(value, "confirmedAt");
    if (!operationKey || !confirmedAt ||
        (method !== "provider_lookup" && method !== "merchant_attestation") ||
        !["confirmed_existing", "confirmed_not_created", "confirmed_cancelled"].includes(outcome ?? "") ||
        !["provider_api_invoice_lookup", "courier_portal", "courier_support"].includes(evidenceSource ?? "")) {
        return null;
    }
    return {
        operationKey,
        method,
        outcome: outcome as UnknownShipmentResolutionEvidence["outcome"],
        evidenceSource: evidenceSource as UnknownShipmentResolutionEvidence["evidenceSource"],
        evidenceNote: stringField(value, "evidenceNote") ?? undefined,
        actorId: stringField(value, "actorId"),
        confirmedAt,
    };
}

async function readUnknownShipmentResolutionTarget(
    db: Database,
    orderId: string,
    shipmentId: string,
) {
    const order = await db.select({
        id: orders.id,
        status: orders.status,
        version: orders.version,
        fulfillmentStatus: orders.fulfillmentStatus,
        shipmentClaimId: orders.shipmentClaimId,
    }).from(orders).where(eq(orders.id, orderId)).get();
    if (!order) throw new NotFoundError("Order not found");

    const shipment = await db.select({
        id: deliveryShipments.id,
        orderId: deliveryShipments.orderId,
        providerId: deliveryShipments.providerId,
        providerType: deliveryShipments.providerType,
        status: deliveryShipments.status,
        rawStatus: deliveryShipments.rawStatus,
        externalId: deliveryShipments.externalId,
        trackingId: deliveryShipments.trackingId,
        metadata: deliveryShipments.metadata,
    }).from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
    if (!shipment) throw new NotFoundError("Shipment not found");
    if (shipment.orderId !== orderId) throw new ValidationError("Shipment does not belong to this order");
    return { order, shipment, metadata: parseShipmentMetadata(shipment.metadata) };
}

function assertCurrentUnknownShipmentResolutionTarget(
    target: Awaited<ReturnType<typeof readUnknownShipmentResolutionTarget>>,
    expectedOrderVersion: number,
): void {
    if (target.order.version !== expectedOrderVersion) {
        throw new ConflictError("Order changed. Reload before resolving shipment recovery.");
    }
    if (target.order.shipmentClaimId !== target.shipment.id) {
        throw new ConflictError("Shipment is no longer the active order recovery claim.");
    }
    const reconciliationReason = stringField(asRecord(target.metadata.reconciliation), "reason");
    if (target.shipment.status !== ShipmentStatus.RECONCILE_REQUIRED ||
        (target.shipment.rawStatus !== PROVIDER_OUTCOME_UNKNOWN && reconciliationReason !== PROVIDER_OUTCOME_UNKNOWN)) {
        throw new ConflictError("Shipment no longer has an unknown courier outcome.");
    }
    if (!target.shipment.providerId || target.shipment.providerType === "manual") {
        throw new ConflictError("Unknown courier resolution requires the original saved delivery provider.");
    }
}

async function persistConfirmedExistingShipment(
    db: Database,
    target: Awaited<ReturnType<typeof readUnknownShipmentResolutionTarget>>,
    expectedOrderVersion: number,
    evidence: UnknownShipmentResolutionEvidence,
    providerStatus: string,
    rawProviderStatus: string,
    booking: Pick<BookedParcel, "externalId" | "trackingId" | "trackingUrl" | "courierChargeMinor" | "labelUrl">,
    paper?: ParcelPaper,
): Promise<void> {
    // The lookup is the courier's newest word: what it said before gives way where a push of it would.
    const { waitingParcel: parcel, ...facts } = target.metadata;
    const before = stringField(asRecord(parcel), "status");
    const nextMetadata = {
        ...facts,
        ...(before && isCourierShipmentStatus(providerStatus) && courierReportLanding(before, providerStatus, false).outcome !== "move" ? { waitingParcel: parcel } : {}),
        reconciliation: {
            required: true,
            reason: "confirmed_existing_shipment",
            providerStatus,
            rawProviderStatus,
        },
        unknownOutcomeResolution: evidence,
    };
    const update = db.update(deliveryShipments).set({
        externalId: booking.externalId,
        trackingId: booking.trackingId,
        trackingUrl: booking.trackingUrl,
        courierChargeMinor: booking.courierChargeMinor,
        labelUrl: booking.labelUrl,
        rawStatus: "confirmed_existing_shipment",
        metadata: JSON.stringify(nextMetadata),
        updatedAt: sql`unixepoch()`,
    }).where(and(
        eq(deliveryShipments.id, target.shipment.id),
        eq(deliveryShipments.status, ShipmentStatus.RECONCILE_REQUIRED),
        eq(deliveryShipments.rawStatus, PROVIDER_OUTCOME_UNKNOWN),
        sql`EXISTS (
            SELECT 1 FROM ${orders}
            WHERE ${orders.id} = ${target.order.id}
              AND ${orders.version} = ${expectedOrderVersion}
              AND ${orders.shipmentClaimId} = ${target.shipment.id}
        )`,
    )).returning({ id: deliveryShipments.id });
    // The paper's row with it: a parcel is never confirmed without a word of its label.
    const [result, papers] = await writeOrderRows(db, target.order.id, [update, ...(paper ? [paperRow(db, target.shipment.id, paper)] : [])]) as [Array<{ id: string }>, Array<{ objectKey: string | null }>?];
    if (result.length === 0) {
        throw new ConflictError("Order or shipment changed. Reload before resolving shipment recovery.");
    }
    // An earlier try may have named the file already, or stored it.
    if (paper) paper.objectKey = papers?.[0]?.objectKey ?? null;
}

/** The booking staff found in the courier's own panel, with the courier's page for it. */
async function confirmedByStaff(courierId: string, found: { externalId: string; trackingId?: string }, couriers?: CourierProvidersSource) {
    const trackingId = found.trackingId ?? found.externalId;
    const courier = await courierFor(couriers, courierId);
    return { externalId: found.externalId, trackingId, ...(courier?.trackingUrl ? { trackingUrl: courier.trackingUrl(trackingId) } : {}) };
}

/** What the courier was told to call this booking: its own reference, never an earlier booking's of the same order. */
function bookingReference(target: { order: { id: string }; metadata: Record<string, unknown> }): string {
    return stringField(target.metadata, "merchantOrderId") ?? target.order.id;
}

async function finishConfirmedExistingShipment(
    db: Database,
    orderId: string,
    shipmentId: string,
    resolution: "provider_confirmed_existing" | "merchant_confirmed_existing",
): Promise<Extract<UnknownShipmentResolutionResult, { status: "repaired" }>> {
    const target = await readUnknownShipmentResolutionTarget(db, orderId, shipmentId);
    if (target.order.shipmentClaimId !== shipmentId ||
        target.shipment.status !== ShipmentStatus.RECONCILE_REQUIRED) {
        return {
            status: "repaired",
            resolution,
            orderId,
            shipmentId,
            orderStatus: target.order.status,
            shipmentStatus: target.shipment.status,
            orderStatusChanged: false,
            inventoryReconciled: true,
            claimCleared: !target.order.shipmentClaimId,
            trackingId: target.shipment.trackingId,
            message: "Courier confirmation was already recorded and shipment recovery is complete.",
            availabilityTransitionVariantIds: [],
        };
    }
    const result = await reconcileOrderShipment(db, orderId, shipmentId);
    return { ...result, resolution };
}

export async function lookupUnknownOrderShipment(
    db: Database,
    input: {
        orderId: string;
        shipmentId: string;
        expectedOrderVersion: number;
        operationKey: string;
        actorId: string | null;
        encryptionKey?: string;
        /** The request's couriers (the active courier apps'); absent: none. */
        couriers?: CourierProvidersSource;
    },
): Promise<Extract<UnknownShipmentResolutionResult, { status: "repaired" }>> {
    let target = await readUnknownShipmentResolutionTarget(db, input.orderId, input.shipmentId);
    const replay = getUnknownShipmentResolutionEvidence(target.metadata);
    if (replay?.operationKey === input.operationKey && replay.outcome === "confirmed_existing") {
        return finishConfirmedExistingShipment(db, input.orderId, input.shipmentId, "provider_confirmed_existing");
    }
    if (replay) throw new ConflictError("This unknown shipment outcome was already resolved.");
    assertCurrentUnknownShipmentResolutionTarget(target, input.expectedOrderVersion);

    const lookup = await lookupShipmentByMerchantOrderId(
        db,
        target.shipment.providerId!,
        bookingReference(target),
        input.encryptionKey,
        input.couriers,
    );
    if (!lookup.confirmed) throw new ConflictError(lookup.message);
    if (lookup.status === ShipmentStatus.UNKNOWN) {
        throw new ConflictError(
            `${lookup.courier} did not return a recognized shipment state. The recovery lock remains active.`,
        );
    }
    if (lookup.status === ShipmentStatus.CANCELLED) {
        throw new ConflictError(
            `${lookup.courier} confirms this order's booking was cancelled. Record a courier-confirmed cancellation to release the shipment lock.`,
        );
    }

    target = await readUnknownShipmentResolutionTarget(db, input.orderId, input.shipmentId);
    assertCurrentUnknownShipmentResolutionTarget(target, input.expectedOrderVersion);
    await persistConfirmedExistingShipment(
        db,
        target,
        input.expectedOrderVersion,
        {
            operationKey: input.operationKey,
            method: "provider_lookup",
            outcome: "confirmed_existing",
            evidenceSource: "provider_api_invoice_lookup",
            actorId: input.actorId,
            confirmedAt: new Date().toISOString(),
        },
        lookup.status,
        lookup.rawStatus,
        lookup.booking,
        lookup.paper,
    );
    try {
        return await finishConfirmedExistingShipment(db, input.orderId, input.shipmentId, "provider_confirmed_existing");
    } finally {
        // The booking stands whatever becomes of its paper.
        if (lookup.paper) await storePaper(db, input.shipmentId, lookup.paper);
    }
}

export async function resolveUnknownOrderShipment(
    db: Database,
    input: UnknownShipmentResolutionInput & {
        orderId: string;
        shipmentId: string;
        actorId: string | null;
        encryptionKey?: string;
        /** The request's couriers (the active courier apps'); absent: none. */
        couriers?: CourierProvidersSource;
    },
): Promise<UnknownShipmentResolutionResult> {
    const target = await readUnknownShipmentResolutionTarget(db, input.orderId, input.shipmentId);
    const replay = getUnknownShipmentResolutionEvidence(target.metadata);
    if (replay?.operationKey === input.operationKey) {
        if (replay.outcome === "confirmed_existing") {
            return finishConfirmedExistingShipment(db, input.orderId, input.shipmentId, "merchant_confirmed_existing");
        }
        if (!target.order.shipmentClaimId) {
            return {
                status: "released",
                resolution: replay.outcome === "confirmed_cancelled"
                    ? "merchant_confirmed_cancelled"
                    : "merchant_confirmed_not_created",
                orderId: input.orderId,
                shipmentId: input.shipmentId,
                claimCleared: true,
                orderVersion: target.order.version,
                message: "Courier confirmation was already recorded and the shipment lock is released.",
            };
        }
    }
    if (replay) throw new ConflictError("This unknown shipment outcome was already resolved.");
    assertCurrentUnknownShipmentResolutionTarget(target, input.expectedOrderVersion);

    // Releasing the lock ("not created" or "cancelled") rests on the staff's
    // own search of the courier: a lookup only ever vetoes (it is
    // positive-only, and Pathao has none). A wrong release lets a re-booking
    // send a second cash-on-delivery parcel.
    if (input.outcome === "confirmed_not_created" || input.outcome === "confirmed_cancelled") {
        const lookup = await lookupShipmentByMerchantOrderId(
            db,
            target.shipment.providerId!,
            bookingReference(target),
            input.encryptionKey,
            input.couriers,
        );
        // A state the store cannot read may be the cancellation itself: then courier support's word counts.
        const unread = lookup.confirmed && lookup.status === ShipmentStatus.UNKNOWN;
        if (lookup.confirmed && (input.outcome === "confirmed_not_created"
            || (lookup.status !== ShipmentStatus.CANCELLED && !(unread && input.evidenceSource === "courier_support")))) {
            throw new ConflictError(input.outcome === "confirmed_not_created"
                ? `${lookup.courier} confirms a shipment for this order. Record the confirmed shipment or a courier-confirmed cancellation; it cannot be marked not created.`
                : unread
                    ? `${lookup.courier} has this order's booking, but gives a status the store can't read. Ask courier support whether it is cancelled, and record their answer with their reference.`
                    : `${lookup.courier} shows this order's booking as active. Record the confirmed shipment instead.`);
        }
        // A lookup that could not run proves nothing: the lock stays, unless
        // courier support answered (the one way out of a lookup that never comes back).
        if (!lookup.confirmed && lookup.reason === "unavailable" && input.evidenceSource !== "courier_support") {
            throw new ConflictError(`${lookup.message} If the lookup stays unavailable, record what courier support confirmed, with their reference.`);
        }
        // The note names the order ID the staff searched the courier for: this booking's, not an earlier one's.
        if (!input.evidenceNote.toLowerCase().includes(bookingReference(target).toLowerCase())) {
            throw new ValidationError(
                `Search the courier for order ID ${bookingReference(target)} and note what it showed, including the order ID.`,
            );
        }
    }

    const evidence: UnknownShipmentResolutionEvidence = {
        operationKey: input.operationKey,
        method: "merchant_attestation",
        outcome: input.outcome,
        evidenceSource: input.evidenceSource,
        evidenceNote: input.evidenceNote,
        actorId: input.actorId,
        confirmedAt: new Date().toISOString(),
    };

    if (input.outcome === "confirmed_existing") {
        await persistConfirmedExistingShipment(
            db,
            target,
            input.expectedOrderVersion,
            evidence,
            ShipmentStatus.PENDING,
            "merchant_confirmed_existing",
            await confirmedByStaff(target.shipment.providerType, input, input.couriers),
        );
        return finishConfirmedExistingShipment(db, input.orderId, input.shipmentId, "merchant_confirmed_existing");
    }

    const finalStatus = input.outcome === "confirmed_cancelled"
        ? ShipmentStatus.CANCELLED
        : ShipmentStatus.FAILED;
    const nextMetadata = { ...target.metadata };
    delete nextMetadata.reconciliation;
    nextMetadata.unknownOutcomeResolution = evidence;
    const [shipmentResult, orderResult] = await writeOrderRows(db, input.orderId, [
        shipmentMove(db, finalStatus, "store", and(
            eq(deliveryShipments.id, input.shipmentId),
            eq(deliveryShipments.rawStatus, PROVIDER_OUTCOME_UNKNOWN),
            sql`EXISTS (
                SELECT 1 FROM ${orders}
                WHERE ${orders.id} = ${input.orderId}
                  AND ${orders.version} = ${input.expectedOrderVersion}
                  AND ${orders.shipmentClaimId} = ${input.shipmentId}
            )`,
        ), {
            rawStatus: input.outcome,
            metadata: JSON.stringify(nextMetadata),
        }).returning({ id: deliveryShipments.id }),
        db.update(orders).set({
            shipmentClaimId: null,
            shipmentClaimExpiresAt: null,
            version: input.expectedOrderVersion + 1,
            updatedAt: sql`unixepoch()`,
        }).where(and(
            eq(orders.id, input.orderId),
            eq(orders.version, input.expectedOrderVersion),
            eq(orders.shipmentClaimId, input.shipmentId),
            sql`EXISTS (
                SELECT 1 FROM ${deliveryShipments}
                WHERE ${deliveryShipments.id} = ${input.shipmentId}
                  AND ${deliveryShipments.status} = ${finalStatus}
                  AND json_extract(${deliveryShipments.metadata}, '$.unknownOutcomeResolution.operationKey') = ${input.operationKey}
            )`,
        )).returning({ version: orders.version }),
        // The claim ends here: the payment events it parked are due now.
        requeueShipmentClaimParkedPaymentEvents(db, input.orderId),
    ]) as [{ id: string }[], { version: number }[], unknown];
    if (!shipmentResult[0] || !orderResult[0]) {
        throw new ConflictError("Order or shipment changed. Reload before resolving shipment recovery.");
    }
    return {
        status: "released",
        resolution: input.outcome === "confirmed_cancelled"
            ? "merchant_confirmed_cancelled"
            : "merchant_confirmed_not_created",
        orderId: input.orderId,
        shipmentId: input.shipmentId,
        claimCleared: true,
        orderVersion: orderResult[0].version,
        message: input.outcome === "confirmed_cancelled"
            ? "Courier cancellation recorded. The shipment lock is released."
            : "Courier confirmation recorded. The shipment lock is released for a new booking.",
    };
}

/** The courier's report staff decide on: its state and its words, as the page showed them. */
export interface ResolvedCourierReport {
    status: string;
    rawStatus: string;
}

/** The report staff saw is not the one the shipment now holds (the courier spoke again, or another decision landed). */
function courierReportChanged(): AppError {
    return new AppError(409, "conflict", "The courier's report changed since you looked. Look at the shipment again before deciding.", { reason: "courier_report_changed" });
}

/** SQL: the held shipment still holds exactly this report, against this previous state. */
function holdsReport(shipmentId: string, report: ResolvedCourierReport) {
    const field = (path: string) => sql`CASE WHEN json_valid(${deliveryShipments.metadata}) THEN json_extract(${deliveryShipments.metadata}, ${path}) END`;
    return sql`EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.id} = ${shipmentId}
        AND ${deliveryShipments.status} = ${ShipmentStatus.RECONCILE_REQUIRED} AND ${deliveryShipments.rawStatus} = ${COURIER_REPORT_HELD}
        AND ${field("$.reconciliation.providerStatus")} = ${report.status}
        AND ${field("$.reconciliation.rawProviderStatus")} = ${report.rawStatus})`;
}

/** What a decision did, beyond the repair: the order that lives again (nobody is told), or the messages the press wrote. */
export type CourierReportDecision = OrderShipmentReconciliationResult & { livesAgain?: { returnedMinor: number; countedOut: number }; outboxIds?: string[] };

/**
 * Staff's decision on a courier's report, for the report they saw (state and
 * words; any other is refused as changed):
 * - `apply` restores a held shipment to the report and moves the order and
 *   stock as a push would; on a shipment kept against that report
 *   (`dismissedReport`, still in the state it was kept in) it applies it after
 *   all;
 * - `keep` restores a held shipment to the state it was in (its
 *   `restore_<previous>` move), moves nothing else, remembers the report as
 *   dismissed (the same report arriving again is recorded, not held again),
 *   and sets it aside on the order's timeline;
 * - `back` keeps it so too, and takes what the parcel carries into the shop.
 *
 * A delivered parcel of an order that was over: `apply` gives the order its
 * life back first (`giveOrderItsLifeBack`).
 */
export async function resolveCourierReport(
    db: Database,
    orderId: string,
    shipmentId: string,
    decision: "apply" | "keep" | "back",
    report: ResolvedCourierReport,
    staff: { actorId: string | null; changesOrders: boolean } = { actorId: null, changesOrders: true },
): Promise<CourierReportDecision> {
    const settled = await settleCourierReport(db, orderId, shipmentId, decision, report, staff);
    if (decision !== "back") return settled;
    // "It came back": the parcel is as it was before the word, and what it still carries comes in with the press.
    const { lines } = await readCarried(db, orderId, shipmentId);
    if (lines.every((line) => line.carried === 0)) return settled;
    const back = await takeParcelBack(db, { orderId, shipmentId, actorId: staff.actorId });
    return { ...settled, orderStatus: back.orderStatus, orderStatusChanged: back.orderStatus !== settled.orderStatus, availabilityTransitionVariantIds: back.availabilityTransitionVariantIds, outboxIds: back.outboxIds };
}

/** Applies the report the parcel is held with; of an order that was over, the order lives again first. */
async function applyHeldReport(db: Database, orderId: string, shipmentId: string, report: ResolvedCourierReport, staff: { actorId: string | null; changesOrders: boolean }): Promise<CourierReportDecision> {
    if (!staff.changesOrders && await readClosedOrderQuestion(db, orderId, shipmentId, report.status)) {
        throw new ForbiddenError("Only staff who may change an order's status can say that the customer has it.");
    }
    const again = await giveOrderItsLifeBack(db, { orderId, shipmentId, reportedStatus: report.status, actorId: staff.actorId });
    const result = await reconcileOrderShipment(db, orderId, shipmentId, { applyCourierReport: report });
    return again ? { ...result, orderStatusChanged: true, livesAgain: again } : result;
}

async function settleCourierReport(
    db: Database,
    orderId: string,
    shipmentId: string,
    decision: "apply" | "keep" | "back",
    report: ResolvedCourierReport,
    staff: { actorId: string | null; changesOrders: boolean },
): Promise<CourierReportDecision> {
    const shipment = await db.select({
        orderId: deliveryShipments.orderId, status: deliveryShipments.status, rawStatus: deliveryShipments.rawStatus,
        metadata: deliveryShipments.metadata, trackingId: deliveryShipments.trackingId, courierName: deliveryShipments.courierName,
    }).from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
    if (!shipment) throw new NotFoundError("Shipment not found");
    if (shipment.orderId !== orderId) throw new ValidationError("Shipment does not belong to this order");
    const metadata = parseShipmentMetadata(shipment.metadata);
    const isHeld = shipment.status === ShipmentStatus.RECONCILE_REQUIRED && shipment.rawStatus === COURIER_REPORT_HELD;

    if (!isHeld) {
        // Apply after all: the report staff kept the shipment against, while it is still as they kept it.
        const dismissed = asRecord(metadata.dismissedReport);
        const keptAs = stringField(dismissed, "previousStatus");
        if (decision !== "apply" || dismissed?.status !== report.status || dismissed?.rawStatus !== report.rawStatus || keptAs !== shipment.status
            || !isCourierShipmentStatus(report.status)) {
            throw courierReportChanged();
        }
        const reconciliation = { required: true, reason: COURIER_REPORT_HELD, providerStatus: report.status, rawProviderStatus: report.rawStatus, previousStatus: keptAs, detectedAt: new Date().toISOString() };
        const field = (path: string) => sql`CASE WHEN json_valid(${deliveryShipments.metadata}) THEN json_extract(${deliveryShipments.metadata}, ${path}) END`;
        const [held] = await writeOrderRows(db, orderId, [shipmentMove(db, ShipmentStatus.RECONCILE_REQUIRED, "store", and(
            eq(deliveryShipments.id, shipmentId),
            eq(deliveryShipments.status, keptAs),
            sql`${field("$.dismissedReport.status")} = ${report.status}`,
            sql`${field("$.dismissedReport.rawStatus")} = ${report.rawStatus}`,
        ), {
            rawStatus: COURIER_REPORT_HELD,
            metadata: JSON.stringify({ ...metadata, dismissedReport: undefined, reconciliation }),
        }).returning({ id: deliveryShipments.id })]) as [Array<{ id: string }>];
        if (held.length === 0) throw courierReportChanged();
        return applyHeldReport(db, orderId, shipmentId, report, staff);
    }

    const held = asRecord(metadata.reconciliation);
    // Compared exactly, as the guard in the write compares them (the courier's words may be empty).
    if (held?.providerStatus !== report.status || held?.rawProviderStatus !== report.rawStatus) throw courierReportChanged();
    if (decision === "apply") return applyHeldReport(db, orderId, shipmentId, report, staff);

    const previous = stringField(held, "previousStatus");
    if (!isCourierShipmentStatus(previous)) throw new ConflictError("The state this shipment was in is not known; apply the courier's report instead.");
    const order = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId)).get();
    if (!order) throw new NotFoundError("Order not found");
    const kept = { ...cleanShipmentRecoveryMetadataObject(metadata), dismissedReport: { status: report.status, rawStatus: report.rawStatus, previousStatus: previous } };
    const [restored] = await writeOrderRows(db, orderId, [
        // Guarded on the very report staff saw, in the same statement.
        shipmentMove(db, previous, "store", and(eq(deliveryShipments.id, shipmentId), holdsReport(shipmentId, report)), {
            rawStatus: previous,
            metadata: JSON.stringify(kept),
        }).returning({ id: deliveryShipments.id }),
        // The dismissed report, on the timeline: what the courier said, and that staff kept the parcel as it was.
        courierReportLine(db, {
            orderId, shipmentId, courierName: shipment.courierName, outcome: "dismissed", previousStatus: previous,
            reportedStatus: report.status, rawStatus: report.rawStatus,
        }, sql`EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.id} = ${shipmentId} AND ${deliveryShipments.status} = ${previous})`),
    ]) as [Array<{ id: string }>, unknown];
    if (restored.length === 0) throw courierReportChanged();
    await askWhereUnitsAre(db, shipmentId);
    return {
        status: "repaired",
        orderId,
        shipmentId,
        orderStatus: order.status,
        shipmentStatus: previous,
        orderStatusChanged: false,
        inventoryReconciled: false,
        claimCleared: false,
        trackingId: shipment.trackingId,
        message: "The shipment is kept as it was; the courier's report is set aside.",
        availabilityTransitionVariantIds: [],
    };
}

/**
 * Restores a held shipment to a courier state (the store's `restore_*` move).
 * Nothing written means another repair moved it first: that is fine when it
 * landed where this one would, and a conflict for staff otherwise.
 */
async function restoreHeldShipment(db: Database, orderId: string, shipmentId: string, to: CourierShipmentStatus, metadata: Record<string, unknown>, guard?: SQL): Promise<void> {
    const [written] = await writeOrderRows(db, orderId, [shipmentMove(db, to, "store", and(eq(deliveryShipments.id, shipmentId), guard), {
        ...parcelWhereabouts(ShipmentStatus.RECONCILE_REQUIRED, to, to),
        rawStatus: (asRecord(metadata.waitingParcel)?.status === to && stringField(asRecord(metadata.waitingParcel), "rawStatus")) || to,
        metadata: cleanShipmentRecoveryMetadata(metadata),
    }).returning({ id: deliveryShipments.id })]) as [Array<{ id: string }>];
    if (written.length > 0) return;
    const now = await db.select({ status: deliveryShipments.status }).from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
    if (now?.status !== to || guard) throw guard ? courierReportChanged() : new ConflictError("The shipment changed while it was being repaired. Reload to see the latest.");
}

/**
 * After a booking is finished: a shipment status past "booked" moves the
 * order as the courier's push would (with the fulfilment ledger following
 * the parcel). Returns the order status after, or null when nothing applies.
 * `passed`: the states it left while its order waited, which the order follows first.
 */
async function followCourierStatus(db: Database, orderId: string, shipmentId: string, status: string, passed: readonly PassedState[] = []): Promise<string | null> {
    if (status === ShipmentStatus.PENDING && passed.length === 0) return null;
    await followParcel(db, shipmentId, status, passed);
    const now = await db.select({ status: orders.status, parcel: deliveryShipments.status, metadata: deliveryShipments.metadata }).from(orders)
        .innerJoin(deliveryShipments, eq(deliveryShipments.id, shipmentId)).where(eq(orders.id, orderId)).get();
    // It is held again: whoever pressed reads what still stands in the way.
    if (now?.parcel === ShipmentStatus.RECONCILE_REQUIRED) {
        throw new ConflictError(stringField(asRecord(parseShipmentMetadata(now.metadata).reconciliation), "error") ?? "The order could not follow this parcel. Reload to see what it waits for.");
    }
    return now?.status ?? null;
}

export async function reconcileOrderShipment(
    db: Database,
    orderId: string,
    shipmentId: string,
    /** Apply a courier's report held for staff: the one they saw, guarded in the restore itself. */
    options: { applyCourierReport?: ResolvedCourierReport } = {},
): Promise<OrderShipmentReconciliationResult> {
    const result = await repairShipment(db, orderId, shipmentId, options).catch((error: unknown) => {
        // Every try lost to another sale of the same item: nothing is written, and the parcel goes on waiting.
        throw isOrderInventoryConflictError(error) ? new ConflictError("Others are changing the stock of this order's items right now. Nothing is lost. Press Repair again.") : error;
    });
    // Words staff decide on that came while the parcel waited are asked now, as their pushes would have been.
    const kept = result.status === "repaired" ? await takeKeptWords(db, shipmentId) : [];
    if (kept.length === 0) return result;
    for (const word of kept) {
        const applied = await applyCourierReport(db, shipmentId, word);
        if (applied.outcome === "applied") await followParcel(db, shipmentId, applied.status, []);
    }
    const now = await db.select({ shipmentStatus: deliveryShipments.status, orderStatus: orders.status }).from(deliveryShipments)
        .innerJoin(orders, eq(orders.id, deliveryShipments.orderId)).where(eq(deliveryShipments.id, shipmentId)).get();
    return now ? { ...result, ...now, orderStatusChanged: result.orderStatusChanged || now.orderStatus !== result.orderStatus } : result;
}

async function repairShipment(
    db: Database,
    orderId: string,
    shipmentId: string,
    options: { applyCourierReport?: ResolvedCourierReport },
): Promise<OrderShipmentReconciliationResult> {
    // Repair settles an expired booking claim first (as the maintenance sweep
    // would): released when its attempt booked nothing, otherwise it becomes
    // the reconciliation or the courier confirmation handled below. A held
    // claim whose attempt moved on (a courier status written before the claim
    // was settled) becomes that reconciliation again, with the status it shows.
    const claim = await db
        .select({
            status: orders.status,
            shipmentClaimId: orders.shipmentClaimId,
            shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
        })
        .from(orders)
        .where(eq(orders.id, orderId))
        .get();
    if (claim?.shipmentClaimId === shipmentId && (!isShipmentClaimLeaseLive(claim) || isShipmentClaimHeld(claim))) {
        const attempt = await db
            .select({ orderId: deliveryShipments.orderId, status: deliveryShipments.status })
            .from(deliveryShipments)
            .where(eq(deliveryShipments.id, shipmentId))
            .get();
        if (attempt && attempt.orderId !== orderId) {
            throw new ValidationError("Shipment does not belong to this order");
        }
        if (attempt?.status !== ShipmentStatus.RECONCILE_REQUIRED) {
            const outcome = await resolveExpiredShipmentClaim(db, orderId, shipmentId);
            if (!outcome.blocked) {
                return {
                    status: "repaired",
                    orderId,
                    shipmentId,
                    orderStatus: claim.status,
                    shipmentStatus: attempt?.status ?? ShipmentStatus.FAILED,
                    orderStatusChanged: false,
                    inventoryReconciled: false,
                    claimCleared: true,
                    trackingId: null,
                    message: "The expired shipment attempt booked nothing. The shipment lock is released.",
                    availabilityTransitionVariantIds: [],
                };
            }
        }
    }

    const shipment = await db
        .select({
            id: deliveryShipments.id,
            orderId: deliveryShipments.orderId,
            status: deliveryShipments.status,
            rawStatus: deliveryShipments.rawStatus,
            externalId: deliveryShipments.externalId,
            trackingId: deliveryShipments.trackingId,
            metadata: deliveryShipments.metadata,
            courierName: deliveryShipments.courierName,
            pickedUpAt: deliveryShipments.pickedUpAt,
        })
        .from(deliveryShipments)
        .where(eq(deliveryShipments.id, shipmentId))
        .get();

    if (!shipment) throw new NotFoundError("Shipment not found");
    if (shipment.orderId !== orderId) {
        throw new ValidationError("Shipment does not belong to this order");
    }
    if (shipment.status !== ShipmentStatus.RECONCILE_REQUIRED) {
        throw new ValidationError("Shipment does not require reconciliation");
    }

    const metadata = parseShipmentMetadata(shipment.metadata);
    if (shipment.rawStatus === PROVIDER_OUTCOME_UNKNOWN ||
        stringField(asRecord(metadata.reconciliation), "reason") === PROVIDER_OUTCOME_UNKNOWN) {
        throw new ConflictError("Shipment outcome is unknown. Obtain provider confirmation before this shipment can be reconciled.");
    }
    const order = await db
        .select({
            id: orders.id,
            status: orders.status,
            paymentStatus: orders.paymentStatus,
            unpaidFor: parcelUnpaidForSql(shipmentId),
            version: orders.version,
            fulfillmentStatus: orders.fulfillmentStatus,
            shipmentClaimId: orders.shipmentClaimId,
        })
        .from(orders)
        .where(eq(orders.id, orderId))
        .get();

    if (!order) throw new NotFoundError("Order not found");
    if (order.shipmentClaimId && order.shipmentClaimId !== shipmentId) {
        throw new ConflictError("Another shipment recovery claim is active for this order.");
    }

    await assertNoRefundLocksOrder(db, orderId, {
        message: "Order has an active refund operation. Complete or reconcile the refund before repairing shipment recovery.",
    });
    await assertNoActivePaymentSessionAttempt(db, orderId);

    const orderStatusSync = asRecord(metadata.orderStatusSync);
    const parcel = waitingParcel(shipment.metadata);
    const syncedStatus = orderStatusSync && (parcel?.status ?? stringField(orderStatusSync, "shipmentStatus"));
    // The courier state the shipment had when its order or stock update failed; a word that is not one restores `pending`.
    const shipmentStatusForSync = syncedStatus === null ? null : isCourierShipmentStatus(syncedStatus) ? syncedStatus : ShipmentStatus.PENDING;
    if (shipmentStatusForSync && order.unpaidFor && saysBuyerHasIt(shipmentStatusForSync)) {
        // The money went back while the parcel waited: the word is said again over a parcel on its road, and asks who has it.
        const said = { status: shipmentStatusForSync, rawStatus: parcel?.rawStatus ?? shipmentStatusForSync };
        await restoreHeldShipment(db, orderId, shipmentId, ShipmentStatus.IN_TRANSIT, { ...metadata, keptWords: [said] });
        return {
            status: "repaired",
            orderId,
            shipmentId,
            orderStatus: order.status,
            shipmentStatus: ShipmentStatus.IN_TRANSIT,
            orderStatusChanged: false,
            inventoryReconciled: false,
            claimCleared: false,
            trackingId: shipment.trackingId,
            message: "The money of this parcel went back meanwhile: say on the order who has it.",
            availabilityTransitionVariantIds: [],
        };
    }
    if (shipmentStatusForSync) {
        // One that ended meanwhile stays as it ended.
        const targetOrderStatus = (isOrderOver(order) ? null : stringField(orderStatusSync, "orderStatus")) ?? order.status;
        let orderStatusChanged = false;
        if (targetOrderStatus !== order.status) {
            validateTransition("order", order.status, targetOrderStatus);
            const statusResult = await db
                .update(orders)
                .set({
                    status: targetOrderStatus,
                    version: order.version + 1,
                    updatedAt: sql`unixepoch()`,
                })
                .where(and(
                    eq(orders.id, orderId),
                    eq(orders.version, order.version),
                    order.shipmentClaimId
                        ? eq(orders.shipmentClaimId, shipmentId)
                        : sql`${orders.shipmentClaimId} IS NULL`,
                    noRefundLocksOrderForIdCondition(orderId),
                    noActivePaymentSessionAttemptForOrderIdCondition(orderId),
                ))
                .returning({ id: orders.id });

            if (statusResult.length === 0) {
                throw new ConflictError("Order changed while shipment recovery was being repaired.");
            }
            orderStatusChanged = true;
        }

        if (targetOrderStatus === OrderStatus.SHIPPED || targetOrderStatus === OrderStatus.DELIVERED) {
            await recordCourierBookingFulfilment(db, orderId, shipmentId);
        }
        const availabilityTransitionVariantIds = await reconcileInventoryForStatus(
            db,
            orderId,
            targetOrderStatus,
        );

        await syncCourierFulfilmentFromShipment(db, shipmentId, shipmentStatusForSync);
        await restoreHeldShipment(db, orderId, shipmentId, shipmentStatusForSync, metadata);

        if (order.shipmentClaimId === shipmentId) {
            await clearShipmentClaim(db, orderId, shipmentId);
        }
        // The order may have been refused before it moved: it follows the parcel now.
        const followed = await followCourierStatus(db, orderId, shipmentId, shipmentStatusForSync, parcel?.passed) ?? targetOrderStatus;

        return {
            status: "repaired",
            orderId,
            shipmentId,
            orderStatus: followed,
            shipmentStatus: shipmentStatusForSync,
            orderStatusChanged: orderStatusChanged || followed !== order.status,
            inventoryReconciled: true,
            claimCleared: order.shipmentClaimId === shipmentId,
            trackingId: shipment.trackingId,
            message: "Shipment inventory reconciliation repaired.",
            availabilityTransitionVariantIds,
        };
    }
    if (order.shipmentClaimId !== shipmentId) {
        // A finisher that lost the race to another marked the shipment after
        // the order was already shipped and its claim cleared: the booking is
        // done, so the shipment only takes its courier status back. A courier's
        // report over a settled shipment was held for staff: Repair applies it
        // (restores the shipment to it and moves the order as a push would).
        const reason = stringField(asRecord(metadata.reconciliation), "reason");
        const courierReport = !order.shipmentClaimId && reason === COURIER_REPORT_HELD;
        // A courier's report is staff's choice, made with its effect in view (`resolveCourierReport`), never a plain Repair.
        if (courierReport && !options.applyCourierReport) {
            throw new ConflictError("The courier reported another outcome for this parcel: apply the report or keep the shipment as it was.");
        }
        const leftover = !order.shipmentClaimId
            && (order.status === OrderStatus.SHIPPED || order.status === OrderStatus.DELIVERED)
            && reason === "expired_order_shipment_claim";
        if (!leftover && !courierReport) throw new ConflictError("Shipment is no longer the active order shipment recovery claim.");
        const reported = safeFinalizedShipmentStatus(shipment, metadata).status;
        // Where the report lands over what the parcel was: the rest of a partly delivered one comes back, and the order asks how much.
        const was = stringField(asRecord(metadata.reconciliation), "previousStatus");
        const landing = courierReport && was ? courierReportLanding(was, reported, shipment.pickedUpAt !== null || was !== ShipmentStatus.CANCELLED) : null;
        // A word that came after the held one and says nothing new leaves the parcel as it was.
        const restored = landing?.outcome === "move" ? landing.status : landing?.outcome === "record" && isCourierShipmentStatus(was) ? was : reported;
        await restoreHeldShipment(db, orderId, shipmentId, restored, metadata,
            options.applyCourierReport ? holdsReport(shipmentId, options.applyCourierReport) : undefined);
        const followed = await followCourierStatus(db, orderId, shipmentId, restored);
        return {
            status: "repaired",
            orderId,
            shipmentId,
            orderStatus: followed ?? order.status,
            shipmentStatus: restored,
            orderStatusChanged: Boolean(followed && followed !== order.status),
            inventoryReconciled: false,
            claimCleared: false,
            trackingId: shipment.trackingId,
            message: courierReport
                ? "The courier's report is applied: the shipment and the order follow it."
                : "The shipment was already finished; its courier status is restored.",
            availabilityTransitionVariantIds: [],
        };
    }

    const finalizedShipmentStatus = safeFinalizedShipmentStatus(shipment, metadata);
    if (!shipment.externalId && !shipment.trackingId && !finalizedShipmentStatus.hasExplicitProviderState) {
        throw new ConflictError("Shipment recovery has no provider proof to finalize safely.");
    }

    const finalOrderStatus =
        order.status === OrderStatus.SHIPPED || order.status === OrderStatus.DELIVERED
            ? order.status
            : OrderStatus.SHIPPED;
    const orderStatusChanged = order.status !== finalOrderStatus;
    const { availabilityTransitionVariantIds } = await commitCourierBooking(db, {
        orderId,
        shipmentId,
        from: "reconcile_required",
        booking: {
            status: finalizedShipmentStatus.status,
            // The courier's own words, when it said any.
            rawStatus: parcel?.rawStatus ?? stringField(asRecord(metadata.reconciliation), "rawProviderStatus") ?? finalizedShipmentStatus.status,
            metadata: cleanShipmentRecoveryMetadata(metadata),
            ...(shipment.trackingId ? { trackingId: shipment.trackingId } : {}),
        },
        courierName: shipment.courierName,
        actorId: null,
        orderStatus: finalOrderStatus,
    });
    // A courier status the shipment already moved to (delivered, returned)
    // moves the order the way a courier push would.
    const followed = await followCourierStatus(db, orderId, shipmentId, finalizedShipmentStatus.status, parcel?.passed);

    return {
        status: "repaired",
        orderId,
        shipmentId,
        orderStatus: followed ?? finalOrderStatus,
        shipmentStatus: finalizedShipmentStatus.status,
        orderStatusChanged: orderStatusChanged || Boolean(followed && followed !== finalOrderStatus),
        inventoryReconciled: true,
        claimCleared: true,
        trackingId: shipment.trackingId,
        message: "Shipment recovery repaired and order finalization completed.",
        availabilityTransitionVariantIds,
    };
}

export const EXPIRED_SHIPMENT_CLAIM_SWEEP_LIMIT = 25;

export interface ExpiredShipmentClaimSweepResult {
    scanned: number;
    /** Attempts that booked nothing: the order is free again. */
    released: number;
    /** Booked attempts finished as Repair would (the order is shipped, the claim cleared). */
    finalized: Array<{ orderId: string; shipmentId: string; orderStatus: string; orderStatusChanged: boolean; trackingId: string | null }>;
    /** Held for staff: an unknown courier outcome, or a booking that could not be finished. */
    held: number;
    failed: number;
    /** Booked attempts left for a later run: the run's budget of finished bookings was spent. */
    waiting: number;
    /**
     * The cursor: the last order looked at, or null once the range wrapped;
     * just before the first booked attempt left waiting, so it leads the next run.
     */
    lastOrderId: string | null;
}

/**
 * The maintenance backstop for dead courier bookings, over every order whose
 * shipment claim lease ran out (the partial claim index holds only claimed
 * orders), after `afterOrderId` so a claim that keeps failing never holds the
 * others back. An attempt that booked nothing is released; a booked attempt
 * (the courier's id is on its row) is finished the way Repair finishes it, so
 * the courier's later pushes apply; an unknown outcome is held for a courier
 * confirmation. Held claims lose their expiry, so they leave this range.
 */
export async function sweepExpiredShipmentClaims(
    db: Database,
    /**
     * `maxFinalized`: booked claims one run finishes (each ships an order: the
     * plan's budget). Past it, booked claims wait (the first leads the next
     * run) and the claims behind them are still released or held; 0 finishes none.
     */
    options: { limit?: number; afterOrderId?: string | null; maxFinalized?: number } = {},
): Promise<ExpiredShipmentClaimSweepResult> {
    const maxFinalized = Math.max(0, Math.floor(options.maxFinalized ?? EXPIRED_SHIPMENT_CLAIM_SWEEP_LIMIT));
    const limit = Math.max(1, Math.min(EXPIRED_SHIPMENT_CLAIM_SWEEP_LIMIT * 4, Math.floor(options.limit ?? EXPIRED_SHIPMENT_CLAIM_SWEEP_LIMIT)));
    // The cursor and order use `id || ''` so the planner reads the partial
    // claim index (claimed orders only), never the primary key's whole range.
    const cursorKey = sql<string>`(${orders.id} || '')`;
    const rows = await db
        .select({ id: orders.id, shipmentClaimId: orders.shipmentClaimId })
        .from(orders)
        .where(and(expiredShipmentClaimCondition(), options.afterOrderId ? sql`${cursorKey} > ${options.afterOrderId}` : undefined))
        .orderBy(cursorKey)
        .limit(limit)
        .all();
    const result: ExpiredShipmentClaimSweepResult = {
        scanned: rows.length,
        released: 0,
        finalized: [],
        held: 0,
        failed: 0,
        waiting: 0,
        // A short page means the range ended: the next run starts over.
        lastOrderId: rows.length === limit ? rows.at(-1)!.id : null,
    };
    let previousId: string | null = options.afterOrderId ?? null;
    /** Where the next run starts when a booked claim was left waiting. */
    let resumeAfter: string | null = null;
    let finishing = 0;
    for (const row of rows) {
        if (!row.shipmentClaimId) continue;
        try {
            const attempt = await db
                .select({ status: deliveryShipments.status, externalId: deliveryShipments.externalId, trackingId: deliveryShipments.trackingId })
                .from(deliveryShipments)
                .where(eq(deliveryShipments.id, row.shipmentClaimId))
                .get();
            const booked = Boolean(attempt && (attempt.externalId || attempt.trackingId)
                && attempt.status !== ShipmentStatus.FAILED && attempt.status !== ShipmentStatus.CANCELLED);
            if (!booked) {
                const outcome = await resolveExpiredShipmentClaim(db, row.id, row.shipmentClaimId);
                if (outcome.blocked) result.held += 1;
                else result.released += 1;
                previousId = row.id;
                continue;
            }
            // The run's budget of finished bookings is spent: this one waits (the
            // first that waits leads the next run), and the sweep goes on, so a
            // claim behind it is still released or held.
            if (finishing >= maxFinalized) {
                if (result.waiting === 0) resumeAfter = previousId ?? "";
                result.waiting += 1;
                continue;
            }
            previousId = row.id;
            finishing += 1;
            try {
                const repaired = await reconcileOrderShipment(db, row.id, row.shipmentClaimId);
                result.finalized.push({
                    orderId: row.id,
                    shipmentId: row.shipmentClaimId,
                    orderStatus: repaired.orderStatus,
                    orderStatusChanged: repaired.orderStatusChanged,
                    trackingId: repaired.trackingId,
                });
            } catch (error) {
                // The claim is held for staff (Repair); the order stays locked.
                result.held += 1;
                console.error(`[fulfilment] Booked shipment ${row.shipmentClaimId} of order ${row.id} could not be finished:`, error);
            }
        } catch (error) {
            result.failed += 1;
            console.error(`[fulfilment] Expired shipment claim ${row.shipmentClaimId} of order ${row.id} could not be resolved:`, error);
        }
    }
    if (resumeAfter !== null) result.lastOrderId = resumeAfter;
    return result;
}

/**
 * Before a courier push for a booked shipment is applied: the push proves the
 * booking exists, so an order still claimed by it (a booking whose invocation
 * died before finishing) is finished first. `in_flight`: the booking may still
 * be finishing, the courier should send again; `unresolved`: it could not be
 * finished now, and the courier should too. A shipment held for staff is
 * `ready`: the push is kept with the hold, and nothing is written over it.
 * A push whose state nobody can read (`said`) finishes nothing: it may say that
 * the courier called the parcel off, and finishing marks the order sent.
 */
export async function settleShipmentClaimForCourierPush(
    db: Database,
    shipmentId: string,
    said: CourierShipmentStatus,
    nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ state: "ready" | "in_flight" | "unresolved"; finalized?: OrderShipmentReconciliationResult }> {
    const shipment = await db
        .select({ orderId: deliveryShipments.orderId, status: deliveryShipments.status, rawStatus: deliveryShipments.rawStatus })
        .from(deliveryShipments)
        .where(eq(deliveryShipments.id, shipmentId))
        .get();
    if (!shipment) return { state: "unresolved" };
    // A courier's report held for staff is theirs to decide: another push never
    // repairs it, but goes on to be kept with the hold (the courier's latest word).
    // Nor one whose order could not follow it: staff put right what refused it.
    const held = shipment.status === ShipmentStatus.RECONCILE_REQUIRED;
    const unread = said === ShipmentStatus.UNKNOWN;
    if (held && (unread || shipment.rawStatus === COURIER_REPORT_HELD || shipment.rawStatus === ORDER_SYNC_FAILED)) return { state: "ready" };
    const order = await db
        .select({ shipmentClaimId: orders.shipmentClaimId, shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt })
        .from(orders)
        .where(eq(orders.id, shipment.orderId))
        .get();
    if (order?.shipmentClaimId !== shipmentId) {
        // Held for staff, unless it is a finished booking another finisher re-marked.
        if (!held || order?.shipmentClaimId) return { state: "ready" };
        try {
            return { state: "ready", finalized: await reconcileOrderShipment(db, shipment.orderId, shipmentId) };
        } catch {
            return { state: "ready" };
        }
    }
    if (isShipmentClaimLeaseLive(order, nowSeconds) && !isShipmentClaimHeld(order)) return { state: "in_flight" };
    if (unread) return { state: "unresolved" };
    try {
        return { state: "ready", finalized: await reconcileOrderShipment(db, shipment.orderId, shipmentId) };
    } catch (error) {
        console.error(`[fulfilment] Shipment ${shipmentId} could not be finished before its courier push:`, error);
        return { state: held ? "ready" : "unresolved" };
    }
}
