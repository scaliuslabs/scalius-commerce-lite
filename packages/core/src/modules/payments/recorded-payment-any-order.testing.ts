// Money received by hand on an order placed for online payment, worked out by
// hand, for SQLite and PostgreSQL alike (recorded-payment-any-order.d1.test.ts,
// recorded-payment-any-order.postgres-native.test.ts). Amounts are in paisa.
import { asc, eq, sql } from "drizzle-orm";
import { expect } from "vitest";
import { codTracking, orderReceipts, orders, paymentPlans } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { recordOrderPayment } from "./recorded-payment";

const P = "acme.fake:pay";
/** Every order: ৳1,500 for one kurta, nothing paid yet unless `paid`. */
const ORDERS = [
  { id: "never_paid", number: 1001, status: "incomplete", method: P },
  { id: "deposit_open", number: 1002, status: "incomplete", method: P, plan: "pending" },
  { id: "deposit_paid", number: 1003, status: "confirmed", method: P, plan: "deposit_paid", paid: 30_000 },
  { id: "deposit_rest", number: 1004, status: "confirmed", method: P, plan: "deposit_paid", paid: 30_000 },
  { id: "race_a", number: 1005, status: "confirmed", method: "cod" },
  { id: "race_b", number: 1006, status: "confirmed", method: "cod" },
  { id: "cancelled", number: 1007, status: "cancelled", method: P },
  { id: "booking", number: 1008, status: "confirmed", method: "cod", claim: "4000000000" },
  // Its booking died: the lease is over, and nobody knows whether the courier got it.
  { id: "booking_died", number: 1009, status: "confirmed", method: "cod", claim: "1" },
  // Held for staff to check, with no end of its own.
  { id: "booking_held", number: 1010, status: "confirmed", method: "cod", claim: "NULL" },
] as const;

export const RECORDED_ANY_ORDER_STATEMENTS: readonly string[] = ORDERS.flatMap((order) => {
  const paid = "paid" in order ? order.paid : 0;
  return [
    `INSERT INTO orders (id, order_number, customer_name, customer_phone, shipping_address, city, zone, currency_code, currency_decimal_places,
        subtotal_amount_minor, total_amount_minor, status, payment_method, payment_status, paid_amount_minor, balance_due_minor, version, shipment_claim_id, shipment_claim_expires_at)
      VALUES ('${order.id}', ${order.number}, 'Rahima', '+8801712345678', 'House 1', 'c', 'z', 'BDT', 2, 150000, 150000, '${order.status}', '${order.method}',
        '${paid ? "partial" : "unpaid"}', ${paid}, ${150_000 - paid}, 1, ${"claim" in order ? `'shp_${order.id}', ${order.claim}` : "NULL, NULL"})`,
    ...("claim" in order ? [`INSERT INTO delivery_shipments (id, order_id, provider_type, status) VALUES ('shp_${order.id}', '${order.id}', 'steadfast', 'creating')`] : []),
    ...(paid ? [`INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status, provider_ref) VALUES ('${order.id}_deposit', '${order.id}', ${paid}, 'BDT', '${P}', 'deposit', 'succeeded', '${order.id}')`] : []),
    ...("plan" in order ? [`INSERT INTO payment_plans (id, order_id, total_amount_minor, deposit_amount_minor, balance_due_minor, status) VALUES ('${order.id}_plan', '${order.id}', 150000, 30000, 120000, '${order.plan}')`] : []),
    ...(order.method === "cod" ? [`INSERT INTO cod_tracking (id, order_id, cod_status) VALUES ('${order.id}_cash', '${order.id}', 'pending')`] : []),
    `INSERT INTO order_receipts (token_hash, order_id, source, status, expires_at) VALUES ('link_${order.id}', '${order.id}', 'pay_link', 'active', 4000000000)`,
  ];
});

export async function assertRecordedOnAnyOrder(db: Database): Promise<void> {
  const record = (orderId: string, amountMinor: number, reference: string) => recordOrderPayment(db, {
    orderId, amountMinor, via: "mobile_wallet", reference, recordedBy: "staff:owner", requestKey: `key-${orderId}-${reference}`,
  });
  const read = async (id: string) => {
    const [order] = await db.select({ status: orders.status, method: orders.paymentMethod, paid: orders.paidAmountMinor, due: orders.balanceDueMinor }).from(orders).where(eq(orders.id, id));
    const [plan] = await db.select({ status: paymentPlans.status, balance: paymentPlans.balanceDueMinor }).from(paymentPlans).where(eq(paymentPlans.orderId, id));
    const links = await db.select({ status: orderReceipts.status }).from(orderReceipts).where(sql`${orderReceipts.tokenHash} = ${`link_${id}`}`).orderBy(asc(orderReceipts.tokenHash));
    return { ...order, plan: plan ? `${plan.status}:${plan.balance}` : null, link: links[0]?.status };
  };

  // Paid in full: a checkout nobody finished is an order now, and its link asks for nothing more.
  await expect(record("never_paid", 150_000, "T1")).resolves.toMatchObject({ paymentStatus: "paid", balanceDueMinor: 0, notificationOutboxId: expect.any(String) });
  expect(await read("never_paid")).toEqual({ status: "pending", method: "manual", paid: 150_000, due: 0, plan: null, link: "cancelled" });

  // Part of it, a deposit still open: the money is the deposit, and the rest is for the door or the link.
  await record("deposit_open", 20_000, "T2");
  expect(await read("deposit_open")).toEqual({ status: "pending", method: P, paid: 20_000, due: 130_000, plan: "deposit_paid:130000", link: "active" });

  // Part of the rest, then all of it, after an online deposit.
  await record("deposit_paid", 50_000, "T3");
  expect(await read("deposit_paid")).toEqual({ status: "confirmed", method: P, paid: 80_000, due: 70_000, plan: "deposit_paid:70000", link: "active" });
  await record("deposit_rest", 120_000, "T4");
  expect(await read("deposit_rest")).toEqual({ status: "confirmed", method: "manual", paid: 150_000, due: 0, plan: "completed:120000", link: "cancelled" });

  await expect(record("cancelled", 1_000, "T5")).rejects.toThrow(/closed/);
  // A courier is being told what to collect right now.
  await expect(record("booking", 1_000, "T6")).rejects.toMatchObject({ status: 409, code: "courier_booking", details: { until: 4_000_000_000 } });
  // One that never finished stops waiting with its lease, and one held for staff waits for nobody.
  for (const id of ["booking_died", "booking_held"]) {
    await record(id, 150_000, `T-${id}`);
    expect(await read(id)).toMatchObject({ paid: 150_000, due: 0 });
    // The courier may have the parcel and its old amount: the cash record stays, so staff are warned.
    expect(await db.select({ status: codTracking.codStatus }).from(codTracking).where(eq(codTracking.orderId, id))).toEqual([{ status: "pending" }]);
  }

  // Two colleagues record one transaction on two orders at the same moment: one of them is told.
  const raced = await Promise.allSettled([record("race_a", 150_000, "TX 9"), record("race_b", 150_000, "tx9")]);
  expect(raced.map((each) => each.status).sort()).toEqual(["fulfilled", "rejected"]);
  const refused = raced.find((each): each is PromiseRejectedResult => each.status === "rejected")!;
  expect(refused.reason).toMatchObject({ code: "payment_reference_used" });
  const [a, b] = [await read("race_a"), await read("race_b")];
  expect(a.paid! + b.paid!).toBe(150_000);
}
