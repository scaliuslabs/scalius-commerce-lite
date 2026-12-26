// Test-only: what an order's page asks of its parcels, and staff doing it.
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { deliveryShipments, orderFulfillmentLines, orderFulfillments } from "@scalius/database/schema";
import { getOrderDetails } from "../orders";
import { expectOrderLeadsOn } from "../orders/order-leads-on.scenario";
import { canBeBack, takeParcelBack } from "./parcel-back";
import { resolveCourierReport } from "./reconcile";

/** The parcels staff can press, or the courier's word they are asked about first: it locks the rest of the order. */
export async function askedOfParcels(db: Database, id: string) {
  const { status, shipmentRecovery } = (await getOrderDetails(db, id))!;
  const parcels = await db.select({ id: deliveryShipments.id, status: deliveryShipments.status, returningAt: deliveryShipments.returningAt })
    .from(deliveryShipments).where(eq(deliveryShipments.orderId, id)).orderBy(deliveryShipments.createdAt, deliveryShipments.id).all();
  const report = shipmentRecovery?.courierReport ?? null;
  return { status, parcels, report, repair: Boolean(shipmentRecovery?.canRepair), pressable: report ? [] : parcels.filter(canBeBack) };
}

export async function expectAWayOn(db: Database, id: string, why: string): Promise<void> {
  const { report, repair, pressable } = await askedOfParcels(db, id);
  await expectOrderLeadsOn(db, id, { why, beside: [...(report ? ["the courier's report"] : pressable.map(() => "it is here")), ...(repair ? ["repair"] : [])] });
}

/** Staff do what they are asked until no parcel of the order asks any more, or it is the buyer's. Of a parcel kept in part one unit came back. */
export async function toTheEnd(db: Database, id: string, why: string, decision: "keep" | "apply" = "keep"): Promise<void> {
  const over = (status: string) => status === "delivered" || status === "completed";
  for (let turn = 0; turn < 8; turn += 1) {
    await expectAWayOn(db, id, why);
    const { report, pressable, status, parcels } = await askedOfParcels(db, id);
    // Of a delivered order only a parcel that comes back is asked about.
    const next = pressable.find((parcel) => !over(status) || parcel.returningAt !== null);
    if (report) {
      const held = parcels.find((parcel) => parcel.status === "reconcile_required")!;
      await resolveCourierReport(db, id, held.id, decision, { status: report.reportedStatus, rawStatus: report.rawStatus });
    } else if (next) {
      const [line] = await db.select({ orderItemId: orderFulfillmentLines.orderItemId }).from(orderFulfillmentLines)
        .innerJoin(orderFulfillments, eq(orderFulfillments.id, orderFulfillmentLines.fulfillmentId)).where(eq(orderFulfillments.shipmentId, next.id)).all();
      const lines = next.status === "partial_delivered" ? [{ orderItemId: line!.orderItemId, quantity: 1, good: 1 }] : undefined;
      expect(await takeParcelBack(db, { orderId: id, shipmentId: next.id, actorId: null, ...(lines ? { lines, countedFor: "kept_in_part" } : {}) }), why).toMatchObject({ outcome: "taken" });
    } else break;
  }
  const { report, pressable, status } = await askedOfParcels(db, id);
  expect(report, why).toBeNull();
  expect(pressable.filter((parcel) => !over(status) || parcel.returningAt !== null), why).toEqual([]);
}
