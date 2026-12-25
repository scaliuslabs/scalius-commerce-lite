// The money of paying any order online, worked out by hand, for SQLite and
// PostgreSQL alike (pay-any-order.d1.test.ts, pay-any-order.postgres-native.test.ts).
// Every amount is in minor units (paisa). P is the gateway the buyer pays with.
export const P = "acme.fake:pay";
const AT = 1_790_000_000;

interface Paid { method: string; amount: number; type?: string }
export interface PayAnyOrderCase {
  name: string;
  order: { status: string; method: string; total: number; paid?: Paid[]; plan?: { deposit: number; status: "deposit_paid" | "completed"; total: number }; termsDays?: number };
  pays: { type: "full" | "deposit" | "balance"; amount: number };
  /** What the order says once the payment landed; null: the order takes none of it, and it goes back to the buyer (`payments.money-asked-for-is-recorded`). */
  after: { paid: number; due: number; paymentStatus: string; method: string; plan?: string } | null;
}

export const PAY_ANY_ORDER_CASES: PayAnyOrderCase[] = [
  {
    name: "cash on delivery, paid online before the parcel is delivered",
    order: { status: "confirmed", method: "cod", total: 150_000 },
    pays: { type: "full", amount: 150_000 },
    after: { paid: 150_000, due: 0, paymentStatus: "paid", method: P },
  },
  {
    // 1,500.00 - 400.00 by gift card = 1,100.00 at the door, now online.
    name: "cash on delivery a gift card partly paid",
    order: { status: "confirmed", method: "cod", total: 150_000, paid: [{ method: "gift_card", amount: 40_000 }] },
    pays: { type: "balance", amount: 110_000 },
    after: { paid: 150_000, due: 0, paymentStatus: "paid", method: P },
  },
  {
    name: "an unpaid invoice",
    order: { status: "delivered", method: "net_terms", total: 290_050, termsDays: 30 },
    pays: { type: "full", amount: 290_050 },
    after: { paid: 290_050, due: 0, paymentStatus: "paid", method: P },
  },
  {
    // 2,900.50 - 1,000.00 by bank transfer = 1,900.50.
    name: "an invoice partly paid by bank transfer",
    order: { status: "delivered", method: "net_terms", total: 290_050, termsDays: 30, paid: [{ method: "manual", amount: 100_000 }] },
    pays: { type: "balance", amount: 190_050 },
    after: { paid: 290_050, due: 0, paymentStatus: "paid", method: P },
  },
  {
    // 1,500.00 - 300.00 deposit = 1,200.00.
    name: "the rest after a deposit, with another gateway than the deposit's",
    order: { status: "confirmed", method: "stripe", total: 150_000, paid: [{ method: "stripe", amount: 30_000, type: "deposit" }], plan: { deposit: 30_000, total: 150_000, status: "deposit_paid" } },
    pays: { type: "balance", amount: 120_000 },
    after: { paid: 150_000, due: 0, paymentStatus: "paid", method: P, plan: "completed" },
  },
  {
    // Paid 1,500.00 by deposit and rest; an edit raised the total to 1,700.00: 200.00 is owed again.
    name: "a paid order that owes again after its total was raised",
    order: {
      status: "confirmed", method: "stripe", total: 170_000,
      paid: [{ method: "stripe", amount: 30_000, type: "deposit" }, { method: "stripe", amount: 120_000, type: "balance" }],
      plan: { deposit: 30_000, total: 150_000, status: "completed" },
    },
    pays: { type: "balance", amount: 20_000 },
    after: { paid: 170_000, due: 0, paymentStatus: "paid", method: P, plan: "completed" },
  },
  {
    name: "less than the rest pays nothing",
    order: { status: "delivered", method: "net_terms", total: 290_050, termsDays: 30, paid: [{ method: "manual", amount: 100_000 }] },
    pays: { type: "balance", amount: 190_000 },
    after: null,
  },
  {
    name: "the whole total of a partly paid order pays nothing",
    order: { status: "confirmed", method: "cod", total: 150_000, paid: [{ method: "gift_card", amount: 40_000 }] },
    pays: { type: "full", amount: 150_000 },
    after: null,
  },
];

/** The order, what was paid on it, its plan, and the session the store opened with P. */
export function seedPayAnyOrderSql(id: string, { order, pays }: PayAnyOrderCase): string {
  const paid = (order.paid ?? []).reduce((sum, each) => sum + each.amount, 0);
  return [
    `INSERT INTO orders (id, customer_name, customer_phone, shipping_address, city, zone, currency_code, currency_decimal_places,
       subtotal_amount_minor, total_amount_minor, status, payment_method, payment_status, paid_amount_minor, balance_due_minor, payment_terms_days, payment_due_at, version)
     VALUES ('${id}', 'Rahima', '+8801712345678', 'House 1', 'c', 'z', 'BDT', 2, ${order.total}, ${order.total}, '${order.status}', '${order.method}',
       '${paid === 0 ? "unpaid" : "partial"}', ${paid}, ${order.total - paid}, ${order.termsDays ?? "NULL"}, ${order.termsDays ? AT : "NULL"}, 1);`,
    ...(order.paid ?? []).map((each, index) => `INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status, provider_ref, created_at, updated_at)
     VALUES ('pay_${id}_${index}', '${id}', ${each.amount}, 'BDT', '${each.method}', '${each.type ?? "balance"}', 'succeeded', 'ref_${id}_${index}', ${AT}, ${AT});`),
    order.plan ? `INSERT INTO payment_plans (id, order_id, total_amount_minor, deposit_amount_minor, balance_due_minor, status)
     VALUES ('plan_${id}', '${id}', ${order.plan.total}, ${order.plan.deposit}, ${order.plan.total - order.plan.deposit}, '${order.plan.status}');` : "",
    `INSERT INTO payment_session_attempts (id, attempt_key, order_id, gateway, payment_type, amount_minor, currency, request_hash, status, provider_session_id, provider_correlation_id)
     VALUES ('psa_${id}', 'payment_session:${id}', '${id}', '${P}', '${pays.type}', ${pays.amount}, 'BDT', 'hash', 'created', 'cs_${id}', 'corr_${id}');`,
  ].filter(Boolean).join("\n");
}

/** P's word that the session was paid. */
export function payAnyOrderEvent(id: string, { pays }: Pick<PayAnyOrderCase, "pays">) {
  return {
    orderId: id, provider: P, amountMinor: pays.amount, currency: "BDT", paymentType: pays.type,
    providerRef: `cs_${id}`, secondaryRef: `ch_${id}`, correlationId: `corr_${id}`,
  };
}

export const orderMoneySql = (id: string) => `SELECT payment_method AS method, payment_status AS "paymentStatus", paid_amount_minor AS paid, balance_due_minor AS due,
  (SELECT status FROM payment_plans WHERE order_id = o.id) AS plan FROM orders o WHERE id = '${id}'`;
