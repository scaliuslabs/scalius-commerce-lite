// Refunds of orders whose total an edit changed, worked out by hand, for
// SQLite and PostgreSQL alike (refund-forgives.d1.test.ts,
// refund-forgives.postgres-native.test.ts). Amounts are minor units (paisa).
// Every order: two items of 1,000.00 each, received in cash.
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { orderPayments, orders } from "@scalius/database/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import { beyondTotalMinorSql } from "../order-kernel";
import { deriveOrderPaymentState, paymentLedgerTotalsSql } from "./payment-state";
import { processRefund } from "./refund-service";

type Step =
  /** An edit's new total. */
  | { total: number }
  /** `items`: how many of the order's items the refund names. */
  | { refund: number; items?: number; goodwill?: true; forgivesAllBut: number };

export interface RefundForgivesCase {
  id: string;
  why: string;
  received: number;
  termsDays?: number;
  steps: Step[];
  after: { due: number; over: number; paid: number; status: string };
}

const TOTAL = 200_000;

export const REFUND_FORGIVES_CASES: RefundForgivesCase[] = [
  { id: "one_less", why: "2,000.00 paid, edited to 1,500.00: the 500.00 back settles it", received: TOTAL,
    steps: [{ total: 150_000 }, { refund: 50_000, forgivesAllBut: 50_000 }], after: { due: 0, over: 0, paid: 150_000, status: "paid" } },
  { id: "one_less_one_more", why: "then edited to 1,700.00: 200.00 is owed", received: TOTAL,
    steps: [{ total: 150_000 }, { refund: 50_000, forgivesAllBut: 50_000 }, { total: 170_000 }], after: { due: 20_000, over: 0, paid: 150_000, status: "partial" } },
  { id: "goodwill_one_more", why: "100.00 goodwill, then edited to 2,300.00: only the 300.00 is owed", received: TOTAL,
    steps: [{ refund: 10_000, forgivesAllBut: 0 }, { total: 230_000 }], after: { due: 30_000, over: 0, paid: 190_000, status: "partial" } },
  { id: "goods_first", why: "edited to 1,500.00, then 400.00 for a returned item: the 500.00 still waits", received: TOTAL,
    steps: [{ total: 150_000 }, { refund: 40_000, items: 1, forgivesAllBut: 0 }], after: { due: 0, over: 50_000, paid: 160_000, status: "paid" } },
  { id: "more_than_edit", why: "edited to 1,500.00, 600.00 back: 100.00 of it is goodwill", received: TOTAL,
    steps: [{ total: 150_000 }, { refund: 60_000, forgivesAllBut: 50_000 }], after: { due: 0, over: 0, paid: 140_000, status: "partially_refunded" } },
  { id: "invoice_part", why: "an invoice paid 1,200.00, 200.00 back: owed again", received: 120_000, termsDays: 30,
    steps: [{ refund: 20_000, forgivesAllBut: 20_000 }], after: { due: 100_000, over: 0, paid: 100_000, status: "partial" } },
  { id: "invoice_goods", why: "an invoice paid 1,200.00, 1,000.00 back for a returned item: not owed again", received: 120_000, termsDays: 30,
    steps: [{ refund: 100_000, items: 1, forgivesAllBut: 0 }], after: { due: 80_000, over: 0, paid: 20_000, status: "partial" } },
  { id: "invoice_goods_all", why: "an invoice paid 1,000.00, all of it back for a returned item: the other item stays owed", received: 100_000, termsDays: 30,
    steps: [{ refund: 100_000, items: 1, forgivesAllBut: 0 }], after: { due: 100_000, over: 0, paid: 0, status: "unpaid" } },
  { id: "invoice_goods_then_all", why: "for an item first, then the rest it held: the other item stays owed", received: 120_000, termsDays: 30,
    steps: [{ refund: 100_000, items: 1, forgivesAllBut: 0 }, { refund: 20_000, forgivesAllBut: 20_000 }], after: { due: 100_000, over: 0, paid: 0, status: "unpaid" } },
  { id: "part_paid_goodwill", why: "goodwill on an order that still owes: a gift is never asked back", received: 120_000,
    steps: [{ refund: 30_000, goodwill: true, forgivesAllBut: 0 }], after: { due: 80_000, over: 0, paid: 90_000, status: "partial" } },
  { id: "invoice_all", why: "all an invoice received goes back: it stays open and owes everything", received: 120_000, termsDays: 30,
    steps: [{ refund: 120_000, forgivesAllBut: 120_000 }], after: { due: TOTAL, over: 0, paid: 0, status: "unpaid" } },
  { id: "deposit_all", why: "a deposit goes back whole: closed, nothing owed", received: 60_000,
    steps: [{ refund: 60_000, forgivesAllBut: 60_000 }], after: { due: 0, over: 0, paid: 0, status: "refunded" } },
  { id: "all", why: "edited to 1,500.00, then everything back: closed, nothing owed", received: TOTAL,
    steps: [{ total: 150_000 }, { refund: TOTAL, forgivesAllBut: 50_000 }], after: { due: 0, over: 0, paid: 0, status: "refunded" } },
];

export function seedRefundForgivesSql({ id, received, termsDays }: RefundForgivesCase): string {
  const at = 1_790_000_000;
  return `INSERT INTO products (id, name, slug, price_minor) VALUES ('kurta', 'Kurta', 'kurta', 100000) ON CONFLICT DO NOTHING;
    INSERT INTO orders (id, customer_name, customer_phone, shipping_address, city, zone, currency_code, currency_decimal_places,
      subtotal_amount_minor, total_amount_minor, status, payment_method, payment_status, paid_amount_minor, balance_due_minor, payment_terms_days, payment_due_at, version)
    VALUES ('${id}', 'Rahima', '+8801712345678', 'House 1', 'c', 'z', 'BDT', 2, ${TOTAL}, ${TOTAL}, 'delivered', '${termsDays ? "manual" : "cod"}',
      '${received === TOTAL ? "paid" : "partial"}', ${received}, ${TOTAL - received}, ${termsDays ?? "NULL"}, ${termsDays ? at : "NULL"}, 1);
    INSERT INTO order_items (id, order_id, product_id, quantity, product_name, unit_price_minor, line_subtotal_minor, fulfilled_quantity)
    VALUES ('${id}_line', '${id}', 'kurta', 2, 'Kurta', 100000, 200000, 2);
    INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status, provider_ref, created_at, updated_at)
    VALUES ('${id}_paid', '${id}', ${received}, 'BDT', '${termsDays ? "manual" : "cod"}', 'full', 'succeeded', '${id}_ref', ${at}, ${at});`;
}

export async function assertRefundForgives(db: Database, each: RefundForgivesCase): Promise<void> {
  const read = async () => (await db.select({
    total: orders.totalAmountMinor, due: orders.balanceDueMinor, paid: orders.paidAmountMinor, status: orders.paymentStatus, over: beyondTotalMinorSql(),
    ...paymentLedgerTotalsSql(each.id),
  }).from(orders).where(eq(orders.id, each.id)).get())!;
  for (const [index, step] of each.steps.entries()) {
    if ("total" in step) {
      // What an edit writes: the total, and the money the one function derives from it.
      const state = deriveOrderPaymentState({ totalAmountMinor: step.total, deferred: each.termsDays !== undefined, ledger: await read() });
      await db.update(orders).set({
        totalAmountMinor: step.total, balanceDueMinor: state.balanceDueMinor, paymentStatus: state.paymentStatus, version: sql`${orders.version} + 1`,
      }).where(eq(orders.id, each.id));
      continue;
    }
    const result = await processRefund(db, {
      orderId: each.id, amountMinor: step.refund, reason: each.why, manualSettlementConfirmed: true, requestKey: `forgives-${each.id}-${index}`,
      ...(step.goodwill ? { goodwill: true } : {}),
      ...(step.items ? { lines: [{ orderItemId: `${each.id}_line`, quantity: step.items }] } : {}),
    });
    expect(result.success, each.why).toBe(true);
    const row = (await db.select({ amount: orderPayments.amountMinor, notForgiven: orderPayments.notForgivenMinor }).from(orderPayments)
      .where(and(eq(orderPayments.orderId, each.id), eq(orderPayments.paymentType, "refund"))).orderBy(asc(orderPayments.createdAt), asc(orderPayments.id))).at(-1)!;
    expect(row, each.why).toEqual({ amount: step.refund, notForgiven: step.forgivesAllBut });
  }
  const order = await read();
  expect({ due: order.due, over: order.over, paid: order.paid, status: order.status }, each.why).toEqual(each.after);
}
