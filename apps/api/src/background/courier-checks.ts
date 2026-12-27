// What the store does with a courier's word on a parcel, whoever brought it (a push, a staff refresh or
// this job), and the job that asks couriers about parcels they have said nothing of
// (rules/shipping/silent-parcels-are-asked.md). The job takes the refresh's path for a real answer;
// anything else only moves the parcel's `last_checked`.
import type { Database } from "@scalius/database/client";
import {
  applyCourierReport,
  askParcelsAgainSoon,
  claimSilentParcels,
  ordersFreeToFollow,
  parcelCouriers,
  parcelUnchanged,
  trackParcel,
  type ClaimedParcel,
  type CourierProviders,
} from "@scalius/core/modules/delivery";
import { followParcel } from "@scalius/core/modules/fulfilment";
import { skipReviewRequest } from "@scalius/core/modules/reviews";
import type { NotificationSender } from "@scalius/core/modules/notifications";
import { storeLimits } from "@scalius/shared/capacity";
import { SILENT_PARCEL_DAYS } from "@scalius/shared/shipment-state";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import { sendOrderStatusChangeNotification } from "../utils/order-notifications";

/** The order, its ledger and its stock follow a parcel's new state, and its buyer hears of the order's. */
export async function followReportedParcel(input: {
  db: Database;
  send: NotificationSender | undefined;
  shipmentId: string;
  status: string;
  trackingId: string | null;
  source: string;
  /** Nobody sends this word again (`followParcel`'s `repairs`): what cannot follow it holds the parcel for staff. */
  holdOnFailure?: boolean;
  /** False for news too old to tell the buyer: the store writes to nobody, now or later. */
  tellBuyer?: boolean;
}) {
  const { db, send, shipmentId, status, trackingId, source } = input;
  const synced = await followParcel(db, shipmentId, status, input.holdOnFailure ? [] : undefined);
  const statusChange = synced?.statusChange ?? null;
  // The delivery scheduled a review request by itself (a trigger on the order).
  if (input.tellBuyer === false && statusChange?.newStatus === "delivered") await skipReviewRequest(db, statusChange.orderId);
  const notificationResult = input.tellBuyer === false ? null : await sendOrderStatusChangeNotification({
    db,
    send,
    statusChange,
    parcel: { shipmentId, trackingId },
    source,
  });
  return { statusChange, notificationResult };
}

/**
 * Asks the couriers of the `limit` parcels silent the longest. A courier that does not answer is not asked
 * again in this run, and nothing of its parcels changes but when they are next due.
 */
export async function askSilentParcels(input: { env: Env; db: Database; couriers: () => Promise<CourierProviders>; limit: number }) {
  const { env, db, limit } = input;
  const now = Math.floor(Date.now() / 1000);
  const afterHours = storeLimits().background.courierSilentHours;
  const claimed = await claimSilentParcels(db, { now, afterHours, limit });
  const open = claimed.filter((parcel) => !parcel.ended);
  if (open.length === 0) return { asked: 0, moved: 0 };
  const free = await ordersFreeToFollow(db, open.map((parcel) => parcel.orderId));
  const rows = await parcelCouriers(db, [...new Set(open.flatMap((parcel) => parcel.providerId ?? []))]);
  // Read once, and only when a parcel is asked about.
  let providers: Promise<CourierProviders> | null = null;
  const couriers = () => (providers ??= input.couriers());
  const key = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
  const silent = new Set<string>();
  const unasked: ClaimedParcel[] = [];
  let asked = 0;
  let moved = 0;
  for (const parcel of open) {
    const provider = parcel.providerId ? rows.get(parcel.providerId) : undefined;
    if (!provider?.isActive || !parcel.externalId || !free.has(parcel.orderId)) continue;
    if (silent.has(provider.id)) {
      unasked.push(parcel);
      continue;
    }
    let answer: Awaited<ReturnType<typeof trackParcel>>;
    asked += 1;
    try {
      answer = await trackParcel(db, provider, parcel.externalId, key, couriers);
    } catch (error) {
      silent.add(provider.id);
      console.warn(`[courier-checks] ${provider.type} gave no answer for shipment ${parcel.id}:`, error instanceof Error ? error.name : typeof error);
      continue;
    }
    // A word the app cannot read is no news: it would take a failed parcel off the list.
    if (answer.status === "unknown" || (answer.status === parcel.status && answer.rawStatus === parcel.rawStatus)) continue;
    try {
      const applied = await applyCourierReport(db, parcel.id, { ...answer, only: parcelUnchanged(parcel) });
      if (applied.outcome !== "applied") continue;
      moved += 1;
      await followReportedParcel({
        db,
        // The notification drain sends it on the next tick.
        send: undefined,
        shipmentId: parcel.id,
        status: applied.status,
        trackingId: parcel.trackingId,
        source: "courier-check",
        holdOnFailure: true,
        // Without a new word for over a week, what happened may have happened long ago: nobody is written to.
        tellBuyer: parcel.updatedAt.getTime() / 1000 >= now - SILENT_PARCEL_DAYS * 86_400,
      });
    } catch (error) {
      console.error(`[courier-checks] shipment ${parcel.id} did not take its courier's answer:`, error);
    }
  }
  await askParcelsAgainSoon(db, unasked, { now, afterHours });
  return { asked, moved };
}
