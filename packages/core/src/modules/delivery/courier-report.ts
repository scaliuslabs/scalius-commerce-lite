// A courier's report about a shipment, applied by the shipment machine
// (@scalius/shared/shipment-state `courierReportOutcome`) and never dropped.
// A courier push and a staff refresh both come here:
//
// - a move the machine declares (an open shipment, a correction of a settled
//   one, a re-report of the state it is in) is written, to the state the
//   report lands in (`courierReportLanding`): the courier's `cancelled` over a
//   parcel it has, and its `returned`, are `returning`, for only staff say that
//   a parcel is back in the store (fulfilment/parcel-back.ts);
// - a late or vague report over a settled shipment (an open state, `unknown`,
//   `delivered` over a partial delivery) is recorded: its words are kept on
//   the shipment, one timeline line per distinct report says so, and nothing
//   moves, holds or locks;
// - a report naming another settled state, which no correction allows, or that
//   a cancelled parcel was delivered whose order cannot follow (it is closed,
//   or its units went again), holds the shipment for staff
//   (`reconcile_required`) with the report as `reconciliation.providerStatus`
//   and the state it was in as `reconciliation.previousStatus`, and writes a
//   timeline line, in one batch: staff apply it or keep the shipment as it was
//   (fulfilment/reconcile.ts `resolveCourierReport`);
// - a shipment held for staff takes no report. One held for a courier's
//   report keeps the courier's latest settled word (staff resolve the report
//   they saw, guarded on it); one held for the store's own reason keeps the
//   newest word, which Repair follows (`takeKeptWord`); one that says less
//   does not take its place (`takesPlaceOf`). The caller
//   acknowledges both; only a report a race kept from being stored has the
//   courier send it again;
// - a report staff kept the shipment against (`dismissedReport`) arriving
//   again is recorded, not held again; a different one holds anew.
import { and, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { safeBatch, type Database } from "@scalius/database/client";
import { deliveryShipments, orderEvents, orderFulfillmentLines, orderFulfillments, orderItems, orders, OrderStatus, ShipmentStatus } from "@scalius/database/schema";
import type { CourierShipmentStatus } from "@scalius/shared/plugins/providers";
import { COURIER_HAS_PARCEL_STATUSES, courierReportLanding, isCourierShipmentStatus, isSettledShipment } from "@scalius/shared/shipment-state";
import { NotFoundError } from "@scalius/core/errors";
import { orderEventData } from "../../utils/agent-attribution";
import { parcelUnpaidForSql, unitsLeftSql } from "../order-kernel";
import { shipmentMove } from "./shipment-move";
import { COURIER_REPORT_HELD } from "./types";
import { timeId } from "../../utils/time-id";

type ShipmentColumns = typeof deliveryShipments.$inferInsert;

export interface CourierReport {
  status: CourierShipmentStatus;
  /** The courier's own words for it. */
  rawStatus: string;
  /** The courier's facts, merged into the shipment's metadata whatever happens. */
  details?: Record<string, unknown>;
  /** Columns a write sets beside the status (`lastChecked`, `updatedAt`). */
  set?: { [K in "lastChecked" | "updatedAt"]?: ShipmentColumns[K] };
}

/** What became of a report. Each caller acts on every outcome. */
export type CourierReportOutcome =
  /** Written: a move, or a re-report of the state the shipment is in. `status` is the state it is in now. */
  | { outcome: "applied"; status: CourierShipmentStatus }
  /** A late or vague report over a settled shipment: its words are kept, nothing moved. */
  | { outcome: "recorded"; status: string }
  /** The settled shipment takes no move to the report: it is held for staff with it now. */
  | { outcome: "held"; previous: string; reported: CourierShipmentStatus }
  /** The shipment waits for staff: this report is stored with the hold (or, a late open one, needs nothing): acknowledge it. */
  | { outcome: "stored" }
  /** This report could not be stored (it lost the race to write it): the courier sends it again. */
  | { outcome: "waiting" };

const ATTEMPTS = 3;

function parseMetadata(value: string | null): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The id of a new timeline line. */
function lineId(): string {
  return timeId("oev", nanoid(8));
}

/**
 * The order's `courier_report` timeline line for one report of one shipment,
 * written only while `landed` holds and only once per distinct report (its
 * outcome, state and words).
 */
export function courierReportLine(
  db: Database,
  input: { orderId: string; shipmentId: string; courierName: string | null; outcome: "held" | "recorded" | "dismissed" | "not_delivered" | "coming_back" | "says_back"; previousStatus: string; reportedStatus: string; rawStatus: string },
  landed: SQL,
) {
  const data = orderEventData({
    shipmentId: input.shipmentId,
    courierName: input.courierName,
    outcome: input.outcome,
    previousStatus: input.previousStatus,
    reportedStatus: input.reportedStatus,
    rawStatus: input.rawStatus,
  });
  const field = (path: string) => sql`CASE WHEN json_valid(${orderEvents.data}) THEN json_extract(${orderEvents.data}, ${path}) END`;
  const same = sql`EXISTS (SELECT 1 FROM ${orderEvents}
    WHERE ${orderEvents.orderId} = ${input.orderId} AND ${orderEvents.kind} = 'courier_report'
      AND ${field("$.shipmentId")} = ${input.shipmentId}
      AND ${field("$.outcome")} = ${input.outcome}
      AND ${field("$.reportedStatus")} = ${input.reportedStatus}
      AND ${field("$.rawStatus")} = ${input.rawStatus})`;
  return db.insert(orderEvents).select(sql`
    SELECT ${lineId()}, ${input.orderId}, 'courier_report', NULL, ${data}, NULL, NULL, unixepoch()
    WHERE ${landed} AND NOT ${same}
  `);
}

/** The words staff act on: why a delivery failed, why a parcel turned back and that the courier says it is back stay on the timeline. */
function newsOf(from: string, reported: CourierShipmentStatus, landed: CourierShipmentStatus): "not_delivered" | "coming_back" | "says_back" | null {
  if (reported === ShipmentStatus.RETURNED && landed !== ShipmentStatus.RETURNED) return "says_back";
  if (landed === ShipmentStatus.RETURNING) return from === landed ? null : "coming_back";
  return landed === ShipmentStatus.DELIVERY_FAILED ? "not_delivered" : null;
}

const HAS_PARCEL: ReadonlySet<string> = new Set(COURIER_HAS_PARCEL_STATUSES);

/** A word no late or vague one takes the place of: the parcel ended, or it is on its way back. */
const saysWhereItEnds = (status: string): boolean => isSettledShipment(status) || status === ShipmentStatus.RETURNING;
const CALLED_OFF: ReadonlySet<string> = new Set([ShipmentStatus.CANCELLED, ShipmentStatus.FAILED]);

/**
 * Whether a word takes the place of one that waits for staff. A vague one
 * (`pending`, `unknown`) takes only a vague one's. "Delivered" and "it comes
 * back" give way only to another end; a parcel called off or given up for
 * lost also to a word only a courier who has it can say.
 */
const takesPlaceOf = (word: string, standing: string): boolean =>
  saysWhereItEnds(word) || !(saysWhereItEnds(standing) || HAS_PARCEL.has(standing))
  || (HAS_PARCEL.has(word) && (CALLED_OFF.has(standing) || !saysWhereItEnds(standing)));

/** What a courier's word says about where the parcel is, for the write that takes a shipment from `from` to `landed` by it. */
export function parcelWhereabouts(from: string, reported: CourierShipmentStatus, landed: CourierShipmentStatus): { pickedUpAt?: SQL | null; returningAt?: SQL | null } {
  const since = (column: typeof deliveryShipments.pickedUpAt | typeof deliveryShipments.returningAt) => sql`COALESCE(${column}, unixepoch())`;
  return {
    ...(HAS_PARCEL.has(reported) ? { pickedUpAt: since(deliveryShipments.pickedUpAt) } : landed === ShipmentStatus.CANCELLED ? { pickedUpAt: null } : {}),
    // A repeated word changes nothing: the rest of a partly delivered parcel that staff have is not on its way again.
    ...(from === landed ? {} : { returningAt: landed === ShipmentStatus.RETURNING || landed === ShipmentStatus.PARTIAL_DELIVERED ? since(deliveryShipments.returningAt) : null }),
  };
}

/** Whether the order of a parcel called off or given up is open and still waits for the units it carried, so that it can follow the parcel. */
async function orderWaitsForParcel(db: Database, orderId: string, shipmentId: string): Promise<boolean> {
  const order = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.id, orderId),
    inArray(orders.status, [OrderStatus.PENDING, OrderStatus.PROCESSING, OrderStatus.CONFIRMED, OrderStatus.SHIPPED]))).get();
  if (!order) return false;
  const gone = await db.select({ id: orderFulfillmentLines.id }).from(orderFulfillmentLines)
    .innerJoin(orderFulfillments, eq(orderFulfillments.id, orderFulfillmentLines.fulfillmentId))
    .innerJoin(orderItems, eq(orderItems.id, orderFulfillmentLines.orderItemId))
    .where(and(eq(orderFulfillments.shipmentId, shipmentId), sql`${unitsLeftSql()} < ${orderFulfillmentLines.quantity}`,
      sql`NOT EXISTS (SELECT 1 FROM ${orderFulfillments} AS stands WHERE stands.shipment_id = ${shipmentId} AND stands.status = 'active')`)).limit(1).get();
  return !gone;
}

/** The word a courier said while the parcel waited for staff, taken out of its facts: none is lost, none is followed twice. */
export async function takeKeptWord(db: Database, shipmentId: string): Promise<CourierReport | null> {
  const row = await db.select({ metadata: deliveryShipments.metadata }).from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
  const { keptWord, ...rest } = parseMetadata(row?.metadata ?? null);
  const word = record(keptWord);
  if (typeof word.status !== "string" || !isCourierShipmentStatus(word.status) || typeof word.rawStatus !== "string") return null;
  const written = await db.update(deliveryShipments).set({ metadata: JSON.stringify(rest) })
    .where(and(eq(deliveryShipments.id, shipmentId), sql`coalesce(${deliveryShipments.metadata}, '') = ${row?.metadata ?? ""}`)).returning({ id: deliveryShipments.id });
  return written.length > 0 ? { status: word.status, rawStatus: word.rawStatus } : null;
}

/** Applies a courier's report to a shipment (see the file's head). */
export async function applyCourierReport(db: Database, shipmentId: string, report: CourierReport): Promise<CourierReportOutcome> {
  for (let attempt = 1; ; attempt += 1) {
    const row = await db.select({
      status: deliveryShipments.status, rawStatus: deliveryShipments.rawStatus, orderId: deliveryShipments.orderId,
      metadata: deliveryShipments.metadata, courierName: deliveryShipments.courierName, pickedUpAt: deliveryShipments.pickedUpAt,
    }).from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
    if (!row) throw new NotFoundError(`Shipment with ID ${shipmentId} not found`);
    const metadata = { ...parseMetadata(row.metadata), ...(report.details ?? {}) };
    // The row as read: its state and its facts (a write that raced another reads again).
    const unchanged = and(eq(deliveryShipments.id, shipmentId), eq(deliveryShipments.status, row.status),
      sql`coalesce(${deliveryShipments.metadata}, '') = ${row.metadata ?? ""}`);

    if (row.status === ShipmentStatus.RECONCILE_REQUIRED) {
      if (row.rawStatus !== COURIER_REPORT_HELD) {
        // Held for the store's own reason: the newest word is kept beside it, and Repair follows it (`takeKeptWord`).
        const standing = record(metadata.keptWord).status ?? record(metadata.orderStatusSync).shipmentStatus;
        if (typeof standing === "string" && !takesPlaceOf(report.status, standing)) return { outcome: "stored" };
        const written = await db.update(deliveryShipments).set({
          lastChecked: report.set?.lastChecked ?? sql`${deliveryShipments.lastChecked}`,
          metadata: JSON.stringify({ ...metadata, keptWord: { status: report.status, rawStatus: report.rawStatus } }),
        }).where(unchanged).returning({ id: deliveryShipments.id });
        if (written.length > 0) return { outcome: "stored" };
        if (attempt >= ATTEMPTS) return { outcome: "waiting" };
        continue;
      }
      const held = record(metadata.reconciliation);
      // A late open report changes nothing; the courier's latest settled word, or that the parcel comes back, replaces the held one.
      const word = report.status === ShipmentStatus.RETURNED ? ShipmentStatus.RETURNING : report.status;
      const same = held.providerStatus === word && held.rawProviderStatus === report.rawStatus;
      if (!saysWhereItEnds(word) || same) return { outcome: "stored" };
      const written = await db.update(deliveryShipments).set({
        lastChecked: report.set?.lastChecked ?? sql`${deliveryShipments.lastChecked}`,
        metadata: JSON.stringify({ ...metadata, reconciliation: { ...held, providerStatus: word, rawProviderStatus: report.rawStatus, updatedAt: new Date().toISOString() } }),
      }).where(unchanged).returning({ id: deliveryShipments.id });
      if (written.length > 0) return { outcome: "stored" };
      if (attempt >= ATTEMPTS) return { outcome: "waiting" };
      continue;
    }

    const landing = courierReportLanding(row.status, report.status, row.pickedUpAt !== null);
    let { outcome } = landing;
    if ((row.status === ShipmentStatus.CANCELLED || row.status === ShipmentStatus.FAILED) && landing.outcome === "move" && isSettledShipment(landing.status)
      && landing.status !== row.status && !await orderWaitsForParcel(db, row.orderId, shipmentId)) outcome = "hold";
    // The buyer has goods nobody paid for, the order being over or their money back: staff say what is true.
    const reachesBuyer = landing.outcome === "move" && landing.status !== row.status
      && (landing.status === ShipmentStatus.DELIVERED || landing.status === ShipmentStatus.PARTIAL_DELIVERED);
    if (reachesBuyer && await db.select({ id: orders.id }).from(orders).where(and(eq(orders.id, row.orderId), sql`${parcelUnpaidForSql(shipmentId)} = 1`)).get()) outcome = "hold";
    // The report staff kept the shipment against, arriving again: recorded, not held again.
    const dismissed = record(metadata.dismissedReport);
    if (outcome === "hold" && dismissed.status === report.status && dismissed.rawStatus === report.rawStatus) outcome = "record";

    if (landing.outcome === "move" && outcome === "move") {
      const { status } = landing;
      if (report.status === ShipmentStatus.RETURNED) metadata.courierSaysBack = true;
      // The machine judges it in the write, from the state read: a report that lost a race reads again.
      const moved = shipmentMove(db, status, "courier", and(eq(deliveryShipments.id, shipmentId), eq(deliveryShipments.status, row.status),
        row.pickedUpAt === null ? isNull(deliveryShipments.pickedUpAt) : isNotNull(deliveryShipments.pickedUpAt),
        // Over since it was read: read again.
        reachesBuyer ? sql`NOT EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${row.orderId} AND ${parcelUnpaidForSql(shipmentId)} = 1)` : undefined), {
        ...report.set,
        ...parcelWhereabouts(row.status, report.status, status),
        rawStatus: report.rawStatus,
        metadata: JSON.stringify(metadata),
        // `updated_at` is since when the courier says it: the same word again is no news.
        ...(row.status === status && row.rawStatus === report.rawStatus ? { updatedAt: sql`${deliveryShipments.updatedAt}` } : {}),
      }).returning({ id: deliveryShipments.id });
      const news = newsOf(row.status, report.status, status);
      const written = !news ? await moved : (await safeBatch(db, [
        moved,
        courierReportLine(db, {
          orderId: row.orderId, shipmentId, courierName: row.courierName, outcome: news,
          previousStatus: row.status, reportedStatus: report.status, rawStatus: report.rawStatus,
        }, sql`EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.id} = ${shipmentId}
          AND ${deliveryShipments.status} = ${status} AND ${deliveryShipments.rawStatus} = ${report.rawStatus})`),
      ] as never) as unknown as [Array<{ id: string }>])[0];
      if (written.length > 0) return { outcome: "applied", status };
    } else if (outcome === "record") {
      // Late or vague: the courier's words are kept beside the settled state, nothing moves.
      const lastReport = { status: report.status, rawStatus: report.rawStatus, at: new Date().toISOString() };
      const kept = sql`EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.id} = ${shipmentId}
        AND ${deliveryShipments.status} = ${row.status}
        AND json_extract(${deliveryShipments.metadata}, '$.lateReport.rawStatus') = ${report.rawStatus})`;
      const [written] = await safeBatch(db, [
        db.update(deliveryShipments).set({
          lastChecked: report.set?.lastChecked ?? sql`${deliveryShipments.lastChecked}`,
          metadata: JSON.stringify({ ...metadata, lateReport: lastReport }),
        }).where(unchanged).returning({ id: deliveryShipments.id }),
        courierReportLine(db, {
          orderId: row.orderId, shipmentId, courierName: row.courierName, outcome: "recorded",
          previousStatus: row.status, reportedStatus: report.status, rawStatus: report.rawStatus,
        }, kept),
      ] as never) as unknown as [Array<{ id: string }>, unknown];
      if (written.length > 0) return { outcome: "recorded", status: row.status };
    } else {
      const reconciliation = {
        required: true,
        reason: COURIER_REPORT_HELD,
        providerStatus: report.status,
        rawProviderStatus: report.rawStatus,
        previousStatus: row.status,
        detectedAt: new Date().toISOString(),
      };
      // The line is pinned to this very report holding this shipment: a concurrent duplicate that did not hold writes none.
      const held = sql`EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.id} = ${shipmentId}
        AND ${deliveryShipments.status} = ${ShipmentStatus.RECONCILE_REQUIRED} AND ${deliveryShipments.rawStatus} = ${COURIER_REPORT_HELD}
        AND json_extract(${deliveryShipments.metadata}, '$.reconciliation.providerStatus') = ${report.status}
        AND json_extract(${deliveryShipments.metadata}, '$.reconciliation.rawProviderStatus') = ${report.rawStatus}
        AND json_extract(${deliveryShipments.metadata}, '$.reconciliation.previousStatus') = ${row.status})`;
      const [written] = await safeBatch(db, [
        shipmentMove(db, ShipmentStatus.RECONCILE_REQUIRED, "store", unchanged, {
          ...report.set,
          rawStatus: COURIER_REPORT_HELD,
          metadata: JSON.stringify({ ...metadata, reconciliation }),
        }).returning({ id: deliveryShipments.id }),
        courierReportLine(db, {
          orderId: row.orderId, shipmentId, courierName: row.courierName, outcome: "held",
          previousStatus: row.status, reportedStatus: report.status, rawStatus: report.rawStatus,
        }, held),
      ] as never) as unknown as [Array<{ id: string }>, unknown];
      if (written.length > 0) return { outcome: "held", previous: row.status, reported: report.status };
    }
    if (attempt >= ATTEMPTS) throw new Error(`Shipment ${shipmentId} kept changing while a courier report was applied.`);
  }
}
