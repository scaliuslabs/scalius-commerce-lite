// Parcels a courier still carries and has said nothing of for a while: which ones the store asks about,
// and which the work list shows (rules/shipping/silent-parcels-are-asked.md). Every read here goes over
// `delivery_shipments_open_idx`: a settled or own-courier parcel is not in it, so no history is walked.
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { getDatabaseProviderForClient, type Database } from "@scalius/database/client";
import { deliveryProviders, deliveryShipments, orders, OrderStatus } from "@scalius/database/schema";
import { COURIER_SHIPMENT_STATUSES, SHIPMENT_STATES, SILENT_PARCEL_DAYS } from "@scalius/shared/shipment-state";
import { qualifiedColumn } from "../../utils/qualified-column";
import {
  activePaymentSessionAttemptExistsCondition,
  noActiveShipmentClaimCondition,
  noRefundLocksOrderForColumnCondition,
} from "../order-kernel";

const DAY_SECONDS = 86_400;
/** A parcel without news (a push, a new word or an ask) for this long is asked about no more. */
export const PARCEL_ASK_ENDS_DAYS = 60;

// Literals, in the index's own order: a bound value could not use the partial index.
const OPEN_STATUSES = sql.raw(COURIER_SHIPMENT_STATUSES.filter((status) => !SHIPMENT_STATES[status].settled).map((status) => `'${status}'`).join(","));
/** A parcel a courier booked and still carries. */
export const openParcelCondition = sql`${deliveryShipments.externalId} IS NOT NULL AND ${deliveryShipments.status} IN (${OPEN_STATUSES})`;
/** The later of the last push or ask and the courier's last new word, in epoch seconds. */
const lastNews = sql`max(coalesce(${deliveryShipments.lastChecked}, 0), ${deliveryShipments.updatedAt})`;

/** `delivery_shipments` read by the open parcels' index (D1 and Turso; PostgreSQL chooses it by itself). */
export const openParcels = (db: Database): SQL => getDatabaseProviderForClient(db) === "postgres"
  ? sql`${deliveryShipments}`
  : sql`delivery_shipments AS delivery_shipments INDEXED BY delivery_shipments_open_idx`;

/**
 * A parcel staff should look at: its courier reports it failed or on hold, or has said nothing new of it for
 * `SILENT_PARCEL_DAYS`. By `updated_at` alone, as the order page counts: an ask that learns nothing is no news.
 * Never the store's own rider's, whatever number staff gave it: they speak for him (the dashboard's `silentDays`).
 */
export function parcelToLookAt(now = Date.now() / 1000): SQL {
  const silent = sql.raw(String(Math.floor(now - SILENT_PARCEL_DAYS * DAY_SECONDS)));
  return sql`${openParcelCondition} AND ${deliveryShipments.providerType} <> 'manual'
    AND (${deliveryShipments.status} IN ('delivery_failed', 'on_hold') OR ${deliveryShipments.updatedAt} <= ${silent})`;
}

/** Orders that are with the buyer for good (or never were orders): a parcel left open on one asks nothing. */
const ORDERS_DONE = sql.join([OrderStatus.INCOMPLETE, OrderStatus.DELIVERED, OrderStatus.COMPLETED].map((status) => sql`${status}`), sql`, `);

/** The orders of parcels to look at, read from the open parcels alone. */
export const parcelToLookAtOrderIds = (db: Database): SQL =>
  sql`SELECT ${deliveryShipments.orderId} AS order_id FROM ${openParcels(db)} WHERE ${parcelToLookAt()}`;

/** Whether one order of `parcelToLookAtOrderIds` still asks for it: any status it can be in while a courier has its goods. */
export const orderHasParcelToLookAt = (): SQL => sql`+${orders.status} NOT IN (${ORDERS_DONE})
  AND EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.orderId} = ${qualifiedColumn(orders.id)} AND ${parcelToLookAt()})`;

/** Due for an ask at `now` (epoch seconds): no news for `afterHours`, and not given up. Numbers are written in, so the shared probe binds nothing. */
function askDue(now: number, afterHours: number): SQL {
  const newest = sql.raw(String(Math.floor(now - afterHours * 3_600)));
  const oldest = sql.raw(String(Math.floor(now - PARCEL_ASK_ENDS_DAYS * DAY_SECONDS)));
  return sql`${openParcelCondition} AND ${lastNews} >= ${oldest} AND ${lastNews} < ${newest}`;
}

export function silentParcelDueProbe(db: Database, now: number, afterHours: number): SQL {
  return sql`SELECT 1 FROM ${openParcels(db)} WHERE ${askDue(now, afterHours)} LIMIT 1`;
}

/**
 * Takes the parcels silent the longest and stamps them in the same write, before any courier is asked: two
 * ticks never ask twice, and a run that dies holds nothing up. One whose courier has said nothing new for
 * `PARCEL_ASK_ENDS_DAYS` leaves the queue for good (`ended`): its stamp goes back to that last word.
 */
export async function claimSilentParcels(db: Database, input: { now: number; afterHours: number; limit: number }) {
  const due = askDue(input.now, input.afterHours);
  const ends = input.now - PARCEL_ASK_ENDS_DAYS * DAY_SECONDS;
  const rows = await db.update(deliveryShipments)
    .set({ lastChecked: sql`CASE WHEN ${deliveryShipments.updatedAt} < ${ends} THEN ${deliveryShipments.updatedAt} ELSE ${input.now} END` })
    // `due` again on the outer row: a second writer that waited for it claims nothing.
    .where(and(due, sql`${deliveryShipments.id} IN (SELECT ${deliveryShipments.id} FROM ${openParcels(db)} WHERE ${due} ORDER BY ${lastNews} LIMIT ${input.limit})`))
    .returning({
      id: deliveryShipments.id,
      orderId: deliveryShipments.orderId,
      providerId: deliveryShipments.providerId,
      externalId: deliveryShipments.externalId,
      trackingId: deliveryShipments.trackingId,
      status: deliveryShipments.status,
      rawStatus: deliveryShipments.rawStatus,
      lastChecked: deliveryShipments.lastChecked,
      updatedAt: deliveryShipments.updatedAt,
    });
  return rows.map((row) => ({ ...row, ended: row.updatedAt.getTime() / 1000 < ends }));
}
export type ClaimedParcel = Awaited<ReturnType<typeof claimSilentParcels>>[number];

/** The shipment as it was read. A write under it never puts an older answer over what came in meanwhile (a push stamps `last_checked`). */
export function parcelUnchanged(read: { status: string; rawStatus: string | null; lastChecked: Date | null }): SQL {
  return and(
    eq(deliveryShipments.status, read.status),
    sql`coalesce(${deliveryShipments.rawStatus}, '') = ${read.rawStatus ?? ""}`,
    read.lastChecked === null ? isNull(deliveryShipments.lastChecked) : eq(deliveryShipments.lastChecked, read.lastChecked),
  )!;
}

/** Claimed parcels whose courier was not asked come up again in an hour, not in a whole cycle. */
export async function askParcelsAgainSoon(db: Database, parcels: readonly ClaimedParcel[], input: { now: number; afterHours: number }): Promise<void> {
  if (parcels.length === 0) return;
  await db.update(deliveryShipments)
    .set({ lastChecked: new Date((input.now - (input.afterHours - 1) * 3_600) * 1000) })
    .where(and(inArray(deliveryShipments.id, parcels.map((parcel) => parcel.id)), sql`${deliveryShipments.lastChecked} = ${input.now}`));
}

/** Of these orders, those no refund, payment or booking holds. */
export async function ordersFreeToFollow(db: Database, orderIds: readonly string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();
  const rows = await db.select({ id: orders.id }).from(orders).where(and(
    inArray(orders.id, [...orderIds]),
    noRefundLocksOrderForColumnCondition(),
    sql`NOT ${activePaymentSessionAttemptExistsCondition(qualifiedColumn(orders.id))}`,
    noActiveShipmentClaimCondition(),
  ));
  return new Set(rows.map((row) => row.id));
}

/** The courier rows these parcels were booked with. */
export async function parcelCouriers(db: Database, providerIds: readonly string[]) {
  if (providerIds.length === 0) return new Map<string, typeof deliveryProviders.$inferSelect>();
  const rows = await db.select().from(deliveryProviders).where(inArray(deliveryProviders.id, [...providerIds]));
  return new Map(rows.map((row) => [row.id, row]));
}
