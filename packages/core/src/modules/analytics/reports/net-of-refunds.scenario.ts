// Test-only: a table of orders money went back on, as portable SQL every
// provider runs, with the totals worked out by hand. Every sales figure and
// the money the order page says is owed must give them. Shared by the D1 and
// PostgreSQL tests, so net of refunds is pinned on both.
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { returnOwedMinorSql } from "../../order-kernel";
import { getDailyActivityData } from "../dashboard.service";
import { deriveOrderPaymentState, notForgivenOf } from "../../payments";
import { createAnalyticsContext } from "./context";
import { getAnalyticsOverview } from "./overview";
import { getAnalyticsReportPage } from "./service";
import { sealEveryFactDay } from "./overview-rollup.assertions";

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
/** 10 August 2026, noon in Dhaka. */
const PLACED = at("2026-08-10T12:00:00+06:00");
const RANGE = { from: "2026-08-01", to: "2026-08-31" } as const;
const NOW = new Date("2026-08-20T12:00:00+06:00");

interface RefundCase {
  id: string;
  why: string;
  status?: "delivered" | "cancelled" | "refunded";
  archived?: true;
  /** Paid in full unless false (cash on delivery never collected). */
  paid?: false;
  /** The payments that came in, when not the total once. */
  received?: number[];
  /** An invoice: what it was never paid stays owed. */
  invoice?: true;
  /** What a bank took back of a payment. */
  withdrawn?: number;
  /** ৳50 of tax on top of the price (৳25 a Kurta). */
  taxed?: true;
  /**
   * Money given back, minor units; `units`: the Kurtas the refund names; `external`: made at the provider, outside
   * Scalius; `card`: it names the gift card; `goodwill`: marked as for no item.
   */
  refunds?: Array<{ minor: number; units?: number; external?: true; card?: true; goodwill?: true }>;
  /** A ৳500 gift card sold beside the Kurtas: no sale, so in no figure but the money. */
  giftCard?: true;
  /** Kurtas accepted and received back. */
  returned?: number;
  /** Money staff chose to keep on the return; `keptGoodwill`, of a goodwill refund that failed. */
  kept?: number;
  keptGoodwill?: number;
  /** By hand, minor units: what the reports say, and what is owed for returned goods. */
  returns: number;
  shipping: number;
  taxes?: number;
  total: number;
  owed: number;
}

/** Every order: two Kurtas at ৳500 (৳1,000 of goods) and ৳60 delivery. */
const CASES: readonly RefundCase[] = [
  { id: "goodwill", why: "৳850 back, nothing returned: 1060 − 850", refunds: [{ minor: 85_000 }],
    returns: 85_000, shipping: 6_000, total: 21_000, owed: 0 },
  { id: "over_goods", why: "৳1,030 back: all the goods, then ৳30 of the delivery: 1060 − 1030", refunds: [{ minor: 103_000 }],
    returns: 100_000, shipping: 3_000, total: 3_000, owed: 0 },
  { id: "return_and_goodwill", why: "one Kurta back and refunded, ৳100 goodwill too: 1060 − 500 − 100", returned: 1, refunds: [{ minor: 10_000, goodwill: true }, { minor: 50_000, units: 1 }],
    returns: 60_000, shipping: 6_000, total: 46_000, owed: 0 },
  { id: "goodwill_then_return", why: "৳100 goodwill, then a Kurta back not refunded yet: the ৳500 is owed in full, and leaves sales when it is paid", returned: 1, refunds: [{ minor: 10_000, goodwill: true }],
    returns: 10_000, shipping: 6_000, total: 96_000, owed: 50_000 },
  { id: "restocking_fee", why: "one Kurta back, ৳450 refunded for it, a ৳50 fee held back: 1060 − 450, and the fee is owed until staff keep it", returned: 1, refunds: [{ minor: 45_000, units: 1 }],
    returns: 45_000, shipping: 6_000, total: 61_000, owed: 5_000 },
  { id: "not_refunded_yet", why: "one Kurta back, nothing refunded: the goods count until the money moves", returned: 1,
    returns: 50_000, shipping: 6_000, total: 56_000, owed: 50_000 },
  { id: "with_delivery", why: "one Kurta back, refunded with its ৳30 of delivery: 1060 − 530", returned: 1, refunds: [{ minor: 53_000, units: 1 }],
    returns: 53_000, shipping: 6_000, total: 53_000, owed: 0 },
  { id: "half_owed", why: "both Kurtas back, one refunded: 1060 − 500, the other still owed", returned: 2, refunds: [{ minor: 50_000, units: 1 }],
    returns: 50_000, shipping: 6_000, total: 56_000, owed: 50_000 },
  { id: "taxed", why: "one of two taxed Kurtas back (৳525), ৳100 goodwill: 1110 − 625", taxed: true, returned: 1, refunds: [{ minor: 10_000, goodwill: true }, { minor: 52_500, units: 1 }],
    returns: 60_000, shipping: 6_000, taxes: 2_500, total: 48_500, owed: 0 },
  { id: "taxed_owed", why: "one of two taxed Kurtas back, nothing refunded: ৳525 is owed, tax included", taxed: true, returned: 1,
    returns: 50_000, shipping: 6_000, taxes: 2_500, total: 58_500, owed: 52_500 },
  { id: "never_paid", why: "cash never collected, one Kurta back: nothing to give back", paid: false, returned: 1,
    returns: 50_000, shipping: 6_000, total: 56_000, owed: 0 },
  { id: "at_provider", why: "one Kurta back, ৳500 refunded in the provider's own dashboard: never owed twice", returned: 1, refunds: [{ minor: 50_000, external: true }],
    returns: 50_000, shipping: 6_000, total: 56_000, owed: 0 },
  { id: "kept", why: "one Kurta back, ৳100 goodwill, staff kept the rest", returned: 1, refunds: [{ minor: 10_000, goodwill: true }], kept: 50_000,
    returns: 10_000, shipping: 6_000, total: 96_000, owed: 0 },
  { id: "kept_goodwill", why: "a ৳300 goodwill refund failed and was kept, then a Kurta came back: its ৳500 is owed in full", returned: 1, keptGoodwill: 30_000,
    returns: 50_000, shipping: 6_000, total: 56_000, owed: 50_000 },
  { id: "full_refund", why: "all of it back, the order still delivered: 1060 − 1060", refunds: [{ minor: 106_000 }],
    returns: 100_000, shipping: 0, total: 0, owed: 0 },
  { id: "full_refund_taxed", why: "all of a taxed order back, still delivered: the goods, the delivery, then the tax: 1110 − 1110", taxed: true, refunds: [{ minor: 111_000 }],
    returns: 100_000, shipping: 0, taxes: 0, total: 0, owed: 0 },
  { id: "nearly_all_taxed", why: "৳1,080 of a taxed ৳1,110 back: ৳30 of the tax is what is left", taxed: true, refunds: [{ minor: 108_000 }],
    returns: 100_000, shipping: 0, taxes: 3_000, total: 3_000, owed: 0 },
  { id: "card_refunded", why: "the gift card's ৳500 back, by its name: the goods are sold in full", giftCard: true, refunds: [{ minor: 50_000, card: true }],
    returns: 0, shipping: 6_000, total: 106_000, owed: 0 },
  { id: "card_and_goodwill", why: "the gift card's ৳500 back and ৳100 goodwill: 1060 − 100", giftCard: true, refunds: [{ minor: 50_000, card: true }, { minor: 10_000 }],
    returns: 10_000, shipping: 6_000, total: 96_000, owed: 0 },
  { id: "card_unnamed", why: "৳500 back that names nothing: nothing says it was the card's, so it is off the goods", giftCard: true, refunds: [{ minor: 50_000 }],
    returns: 50_000, shipping: 6_000, total: 56_000, owed: 0 },
  { id: "paid_twice", why: "a second ৳1,060 came and went back: the store still holds 1060", received: [106_000, 106_000], refunds: [{ minor: 106_000 }],
    returns: 0, shipping: 6_000, total: 106_000, owed: 0 },
  { id: "paid_twice_and_goodwill", why: "the second ৳1,060 back, and ৳60 goodwill: 1060 − 60", received: [106_000, 106_000], refunds: [{ minor: 106_000 }, { minor: 6_000 }],
    returns: 6_000, shipping: 6_000, total: 100_000, owed: 0 },
  { id: "paid_twice_and_return", why: "the second ৳1,060 back, one Kurta back and not refunded yet: the goods count, and its ৳500 is owed (the refund of a late payment is marked as for no item)", received: [106_000, 106_000], refunds: [{ minor: 106_000, goodwill: true }], returned: 1,
    returns: 50_000, shipping: 6_000, total: 56_000, owed: 50_000 },
  { id: "part_paid", why: "an invoice paid ৳400 so far, ৳100 of it back: the store holds 300 and is owed 760 again", received: [40_000], invoice: true, refunds: [{ minor: 10_000 }],
    returns: 0, shipping: 6_000, total: 106_000, owed: 0 },
  { id: "deposit_twice", why: "a ৳400 deposit came twice and one went back: the store holds 400 and is owed 660", received: [40_000, 40_000], refunds: [{ minor: 40_000 }],
    returns: 0, shipping: 6_000, total: 106_000, owed: 0 },
  { id: "deposit_back", why: "a ৳400 deposit, all of it back: the store holds nothing and is owed nothing", received: [40_000], refunds: [{ minor: 40_000 }],
    returns: 100_000, shipping: 0, total: 0, owed: 0 },
  { id: "bank_took_all", why: "paid once, and the bank took ৳1,060 back: 1060 − 1060", withdrawn: 106_000,
    returns: 100_000, shipping: 0, total: 0, owed: 0 },
  { id: "bank_took_second", why: "paid twice, and the bank took the second back: the store still holds 1060", received: [106_000, 106_000], withdrawn: 106_000,
    returns: 0, shipping: 6_000, total: 106_000, owed: 0 },
];
/** Not a sale, but its money went back all the same: Refunded counts it. */
const CANCELLED_REFUND = 106_000;

function orderStatements(row: Pick<RefundCase, "id" | "status" | "archived" | "paid" | "received" | "invoice" | "withdrawn" | "taxed" | "giftCard" | "refunds" | "returned" | "kept" | "keptGoodwill">): string[] {
  const { id } = row;
  const tax = row.taxed ? 5_000 : 0;
  const total = 106_000 + tax + (row.giftCard ? 50_000 : 0);
  const refunds = row.refunds ?? [];
  const received = row.paid === false ? [] : row.received ?? [total];
  const sum = (amounts: readonly number[]) => amounts.reduce((all, amount) => all + amount, 0);
  // The money of its row, as every writer keeps it.
  const receivedMinor = sum(received);
  const returnedMinor = sum(refunds.map((refund) => refund.minor));
  const partPaid = receivedMinor < total && (row.invoice || returnedMinor < receivedMinor);
  let beyondMinor = Math.max(0, receivedMinor - (row.withdrawn ?? 0) - total);
  // What each refund does not let the buyer off, as its claim decides.
  const notForgiven = refunds.map((refund) => {
    const minor = notForgivenOf({
      amountMinor: refund.minor, balanceDueMinor: partPaid ? total - receivedMinor : 0, owedForGoodsMinor: 0, beyondMinor,
      namedValueMinor: refund.card ? 50_000 : refund.units ? refund.units * (50_000 + tax / 2) : null, goodwill: refund.goodwill === true,
    });
    if (!partPaid) beyondMinor -= minor;
    return minor;
  });
  // Goods back that no refund paid for: the buyer owes that much less.
  const unsettledGoodsMinor = Math.max(0, (row.returned ?? 0) * (50_000 + tax / 2) - sum(refunds.map((refund, index) => refund.goodwill ? 0 : refund.minor - notForgiven[index]!)) - (row.kept ?? 0));
  const money = deriveOrderPaymentState({
    totalAmountMinor: total, deferred: row.invoice === true,
    ledger: { receivedMinor, returnedMinor, notForgivenMinor: sum(notForgiven), withdrawnMinor: row.withdrawn ?? 0, unsettledGoodsMinor },
  });
  const statements = [
    `INSERT INTO orders (id, customer_name, customer_phone, shipping_address, city, zone, city_name,
      currency_code, subtotal_amount_minor, shipping_amount_minor, discount_amount_minor, tax_amount_minor, total_amount_minor,
      shop_currency, subtotal_shop_minor, shipping_shop_minor, discount_shop_minor, tax_shop_minor, total_shop_minor,
      prices_include_tax, status, payment_method, payment_status, paid_amount_minor, disputed_minor, balance_due_minor,
      fulfillment_status, requires_shipping, channel, channel_source, created_at, updated_at, deleted_at)
    VALUES ('${id}', 'Buyer', '+8801711000000', 'Road 1', 'city_dhaka', 'zone_1', 'Dhaka',
      'BDT', 100000, 6000, 0, ${tax}, ${total}, 'BDT', 100000, 6000, 0, ${tax}, ${total},
      0, '${row.status ?? "delivered"}', 'cod', '${money.paymentStatus}', ${money.paidAmountMinor}, ${money.disputedMinor}, ${money.balanceDueMinor},
      'complete', 1, 'admin', '${id}', ${PLACED}, ${PLACED}, ${row.archived ? PLACED : "NULL"})`,
    `INSERT INTO order_items (id, order_id, product_id, quantity, product_name, unit_price_minor, line_subtotal_minor,
      discount_amount_minor, taxable_amount_minor, tax_amount_minor, fulfillment_type, fulfilled_quantity, created_at)
    VALUES ('${id}_line', '${id}', 'prod_kurta', 2, 'Kurta', 50000, 100000, 0, 100000, ${tax}, 'ship', 2, ${PLACED})`,
  ];
  if (row.giftCard) {
    statements.push(`INSERT INTO order_items (id, order_id, product_id, quantity, product_name, unit_price_minor, line_subtotal_minor, discount_amount_minor, tax_amount_minor, fulfillment_type, created_at)
      VALUES ('${id}_card', '${id}', 'prod_kurta', 1, 'Gift card', 50000, 50000, 0, 0, 'gift_card', ${PLACED})`);
  }
  for (const [index, amount] of received.entries()) {
    statements.push(`INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status, created_at, updated_at)
      VALUES ('${id}_paid_${index}', '${id}', ${amount}, 'BDT', 'cod', 'full', 'succeeded', ${PLACED}, ${PLACED})`);
  }
  if (row.withdrawn) {
    statements.push(`INSERT INTO payment_disputes (id, order_id, payment_id, gateway, dispute_ref, status, funds, amount_minor, counted_minor, currency)
      VALUES ('${id}_dispute', '${id}', '${id}_paid_${received.length - 1}', 'stripe', '${id}_dispute', 'lost', 'withdrawn', ${row.withdrawn}, ${row.withdrawn}, 'BDT')`);
  }
  for (const [index, refund] of refunds.entries()) {
    const refundId = `${id}_refund_${index}`;
    if (!refund.external) {
      statements.push(`INSERT INTO order_refunds (id, order_id, status, currency, amount_minor, goodwill) VALUES ('${refundId}', '${id}', 'pending', 'BDT', ${refund.minor}, ${refund.goodwill ? 1 : 0})`);
      if (refund.card) statements.push(`INSERT INTO order_refund_lines (id, refund_id, order_id, order_item_id, quantity) VALUES ('${refundId}_line', '${refundId}', '${id}', '${id}_card', 1)`);
      if (refund.units) statements.push(`INSERT INTO order_refund_lines (id, refund_id, order_id, order_item_id, quantity) VALUES ('${refundId}_line', '${refundId}', '${id}', '${id}_line', ${refund.units})`);
      // Settled once its lines are written, as the app does.
      statements.push(`UPDATE order_refunds SET status = 'refunded' WHERE id = '${refundId}'`);
    }
    statements.push(`INSERT INTO order_payments (id, order_id, amount_minor, not_forgiven_minor, currency, payment_method, payment_type, status, metadata, created_at, updated_at)
      VALUES ('${refundId}_paid', '${id}', ${refund.minor}, ${notForgiven[index]}, 'BDT', 'cod', 'refund', 'refunded',
        ${refund.external ? `'{"source":"external_refund_webhook"}'` : "'{}'"}, ${PLACED + 3600}, ${PLACED + 3600})`);
    if (!refund.external) statements.push(`INSERT INTO refund_attempts (id, attempt_key, refund_group_id, order_id, source_payment_id, refund_payment_id, gateway, amount_minor, currency, reason, request_hash, provider_idempotency_key, refund_reference, status)
      VALUES ('${refundId}_try', '${refundId}_try', '${refundId}', '${id}', '${id}_paid_0', '${refundId}_paid', 'cod', ${refund.minor}, 'BDT', 'x', 'h', '${refundId}_k', '${refundId}_r', 'refunded')`);
  }
  if (row.returned) {
    statements.push(
      `INSERT INTO order_returns (id, order_id, status, reason, actor_type, source) VALUES ('${id}_return', '${id}', 'completed', 'Size', 'admin', 'admin')`,
      `INSERT INTO order_return_lines (id, return_id, order_id, order_item_id, inventory_tracked, requested_quantity, approved_quantity, received_quantity, untracked_quantity)
        VALUES ('${id}_return_line', '${id}_return', '${id}', '${id}_line', 0, ${row.returned}, ${row.returned}, ${row.returned}, ${row.returned})`,
    );
  }
  if (row.keptGoodwill) {
    statements.push(`INSERT INTO order_events (id, order_id, kind, data, created_at) VALUES ('${id}_kept_goodwill', '${id}', 'refund_kept', '{"amountMinor":${row.keptGoodwill},"returnedMinor":0}', ${PLACED + 7200})`);
  }
  if (row.kept) {
    statements.push(`INSERT INTO order_events (id, order_id, kind, data, created_at) VALUES ('${id}_kept', '${id}', 'refund_kept', '{"amountMinor":${row.kept}}', ${PLACED + 7200})`);
  }
  return statements;
}

export const NET_OF_REFUNDS_STATEMENTS: readonly string[] = [
  `INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('prod_kurta', 'Kurta', 'kurta', 50000, 1)`,
  ...CASES.flatMap(orderStatements),
  ...orderStatements({ id: "cancelled", status: "cancelled", refunds: [{ minor: CANCELLED_REFUND }] }),
  ...orderStatements({ id: "archived", archived: true, refunds: [{ minor: 10_000 }] }),
];

/** Every reader gives the hand-worked totals: a live report and the overview from facts and from sealed buckets, per order and summed, and Home's revenue. */
export async function assertNetOfRefunds(db: Database): Promise<void> {
  const sum = (of: (row: RefundCase) => number) => CASES.reduce((total, row) => total + of(row), 0);
  const expected = {
    orders: CASES.length,
    grossSales: CASES.length * 100_000,
    discounts: 0,
    returns: sum((row) => row.returns),
    netSales: sum((row) => 100_000 - row.returns),
    shipping: sum((row) => row.shipping),
    taxes: sum((row) => row.taxes ?? 0),
    totalSales: sum((row) => row.total),
  };
  // The table itself adds up: once money went back on an order paid once, total sales is what the store kept.
  for (const row of CASES) {
    expect(100_000 - row.returns + row.shipping + (row.taxes ?? 0), row.why).toBe(row.total);
    const refunded = (row.refunds ?? []).reduce((total, refund) => total + refund.minor, 0);
    if (refunded > 0 && !row.received && !row.giftCard) expect(106_000 + (row.taxed ? 5_000 : 0) - refunded, row.why).toBe(row.total);
  }

  const ctx = await createAnalyticsContext(db, "Asia/Dhaka", NOW);
  const read = async () => (await getAnalyticsOverview(ctx, { range: RANGE, comparison: "none", granularity: "day" })).current;
  const assertOverview = (period: Awaited<ReturnType<typeof read>>) => {
    expect(period.totals).toMatchObject(expected);
    // Refunded is every taka that went back, the cancelled order's too: the Refunds report's figure.
    expect(period.payments.refunded).toBe(sum((row) => (row.refunds ?? []).reduce((total, refund) => total + refund.minor, 0)) + CANCELLED_REFUND);
    for (const row of CASES) {
      expect(period.breakdowns.channel.find((channel) => channel.label === row.id), row.why)
        .toMatchObject({ returns: row.returns, netSales: 100_000 - row.returns, shipping: row.shipping, taxes: row.taxes ?? 0, totalSales: row.total });
    }
  };
  assertOverview(await read());

  // The live reports share the rule, and the Refunds report the same money.
  const page = { ...RANGE, pageSize: 50 };
  const byChannel = await getAnalyticsReportPage(ctx, "sales_by_channel", page, { customers: true, costs: true });
  for (const row of CASES) {
    expect(byChannel.rows.find((channel) => channel.values.source === row.id)?.values, row.why)
      .toMatchObject({ returns: row.returns, net_sales: 100_000 - row.returns, total_sales: row.total });
  }
  const refunds = await getAnalyticsReportPage(ctx, "finance_refunds", page, { customers: true, costs: true });
  expect(refunds.totals.refunded).toBe((await read()).payments.refunded);

  // Home's orders and revenue are the overview's sales orders and total sales: the cancelled one is neither.
  const days = await getDailyActivityData(db, 20, "Asia/Dhaka", NOW);
  expect(days.find((day) => day.date === "2026-08-10")).toMatchObject({ orders: CASES.length, revenue: expected.totalSales / 100 });

  // Sealed buckets give the same figures.
  await sealEveryFactDay(db);
  assertOverview(await read());
}

/** What the store owes for returned goods, beside what the reports say. */
export async function assertReturnsOwed(db: Database): Promise<void> {
  for (const row of CASES) {
    const facts = await db.select({ owedMinor: returnOwedMinorSql() }).from(orders).where(eq(orders.id, row.id)).get();
    expect(facts?.owedMinor, row.why).toBe(row.owed);
  }
}
