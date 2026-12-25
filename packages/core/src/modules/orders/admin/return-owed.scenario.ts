// Test-only: what a store owes for returned goods, by hand, on orders where
// other money went back first. The order list, the order page, the refund the
// server suggests and "Keep the rest" must all give the same sum, on SQLite
// (return-owed.d1.test.ts) and PostgreSQL (return-owed.postgres-native.test.ts).
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { owedReturnRefund } from "../../order-kernel";
import { getOrderDetails } from "./detail";
import { listOrders } from "./list";
import { keepOwedRefund } from "./refund-kept";

/**
 * Every order: three Kurtas for ৳2,300 (a third is no whole poisha), a ৳500
 * mug and ৳200 delivery, paid ৳3,000. ৳100 went back as goodwill and ৳500 for
 * the mug, before `returned` Kurtas came back, one return each.
 */
const CASES = [
  { id: "one_back", returned: 1, disputed: 0, owed: 76_666 },
  { id: "two_back", returned: 2, disputed: 0, owed: 153_333 },
  // The three single returns add up to the line, not a poisha less.
  { id: "all_back", returned: 3, disputed: 0, owed: 230_000 },
  // An open dispute already pulled ৳1,000 back to the buyer.
  { id: "bank_took", returned: 3, disputed: 100_000, owed: 130_000 },
] as const;

export const RETURN_OWED_STATEMENTS: readonly string[] = [
  "INSERT INTO products (id, name, slug, price_minor) VALUES ('kurta', 'Kurta', 'kurta', 80000), ('mug', 'Mug', 'mug', 50000)",
  ...CASES.flatMap(({ id, returned, disputed }) => [
    `INSERT INTO orders (id, customer_name, customer_phone, currency_code, currency_decimal_places, requires_shipping,
        subtotal_amount_minor, shipping_amount_minor, discount_amount_minor, tax_amount_minor, total_amount_minor,
        paid_amount_minor, balance_due_minor, disputed_minor, status, payment_method, payment_status, fulfillment_status)
      VALUES ('${id}', 'Buyer', '+8801711000000', 'BDT', 2, 0, 290000, 20000, 10000, 0, 300000,
        240000, 0, ${disputed}, 'delivered', 'stripe', 'partially_refunded', 'complete')`,
    `INSERT INTO order_items (id, order_id, product_id, quantity, product_name, unit_price_minor, line_subtotal_minor, discount_amount_minor, fulfillment_type, fulfilled_quantity)
      VALUES ('${id}_kurta', '${id}', 'kurta', 3, 'Kurta', 80000, 240000, 10000, 'ship', 3), ('${id}_mug', '${id}', 'mug', 1, 'Mug', 50000, 50000, 0, 'ship', 1)`,
    `INSERT INTO order_refunds (id, order_id, status, currency, amount_minor) VALUES ('${id}_goodwill', '${id}', 'refunded', 'BDT', 10000), ('${id}_for_mug', '${id}', 'refunded', 'BDT', 50000)`,
    `INSERT INTO order_refund_lines (id, refund_id, order_id, order_item_id, quantity) VALUES ('${id}_mug_line', '${id}_for_mug', '${id}', '${id}_mug', 1)`,
    `INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status)
      VALUES ('${id}_paid', '${id}', 300000, 'BDT', 'stripe', 'full', 'succeeded'),
        ('${id}_goodwill_paid', '${id}', 10000, 'BDT', 'stripe', 'refund', 'refunded'), ('${id}_mug_paid', '${id}', 50000, 'BDT', 'stripe', 'refund', 'refunded')`,
    ...Array.from({ length: returned }, (_, n) => [
      `INSERT INTO order_returns (id, order_id, status, reason, actor_type, source) VALUES ('${id}_r${n}', '${id}', 'completed', 'Size', 'admin', 'admin')`,
      `INSERT INTO order_return_lines (id, return_id, order_id, order_item_id, inventory_tracked, requested_quantity, approved_quantity, received_quantity, untracked_quantity)
        VALUES ('${id}_l${n}', '${id}_r${n}', '${id}', '${id}_kurta', 0, 1, 1, 1, 1)`,
    ]).flat(),
  ]),
];

export async function assertReturnOwedEverywhere(db: Database): Promise<void> {
  const listed = new Map((await listOrders(db, { limit: 20 })).orders.map((order) => [order.id, order.refundDue]));
  for (const { id, returned, owed } of CASES) {
    expect(await owedReturnRefund(db, id), id).toEqual({ amountMinor: owed, lines: [{ orderItemId: `${id}_kurta`, quantity: returned }] });
    expect(listed.get(id), id).toBe(owed / 100);
    expect((await getOrderDetails(db, id))?.refundDue, id).toBe(owed / 100);
    expect(await keepOwedRefund(db, id, null), id).toEqual({ keptMinor: owed, replayed: false });
    expect((await getOrderDetails(db, id))?.refundDue, id).toBe(0);
  }
}
