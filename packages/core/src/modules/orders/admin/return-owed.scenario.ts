// Test-only: what a store owes for returned goods, by hand and against a plain
// model of the rule. The order list, the order page, Money to return and
// "Keep the rest" must all give the same sum, on SQLite
// (return-owed.d1.test.ts) and PostgreSQL (return-owed.postgres-native.test.ts).
import { asc, sql } from "drizzle-orm";
import { expect } from "vitest";
import { orders } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { beyondTotalMinorSql, markMoneyOwedBack, owesMoneyBackSql, returnOwedMinorSql } from "../../order-kernel";
import { getOrderDetails } from "./detail";
import { listOrders } from "./list";
import { keepOwedRefund } from "./refund-kept";

interface Line { id: string; units: number; netMinor: number }
type Units = Partial<Record<string, number>>;
/** What happened to an order after it was paid, in this order. */
type Step =
  | { back: Units }
  | { refund: number; names?: Units; goodwill?: true; external?: true }
  /** Money that came late and never counted for the order (set aside), and all of it going back. */
  | { setAsideAndBack: number }
  | { bankTook: number }
  | { kept: number };

const goodsMinor = (lines: readonly Line[]) => lines.reduce((sum, line) => sum + line.netMinor, 0);

/** One order of these lines, all paid, and the steps after. */
function orderStatements(id: string, lines: readonly Line[], steps: readonly Step[], deliveryMinor = 0, paidMinor = goodsMinor(lines) + deliveryMinor): string[] {
  const totalMinor = goodsMinor(lines) + deliveryMinor;
  const refundedMinor = steps.reduce((sum, step) => sum + ("refund" in step ? step.refund : 0), 0);
  const disputedMinor = steps.reduce((sum, step) => sum + ("bankTook" in step ? step.bankTook : 0), 0);
  const named = (units: Units) => Object.entries(units).filter(([, count]) => count! > 0);
  return [
    `INSERT INTO orders (id, customer_name, customer_phone, currency_code, currency_decimal_places, requires_shipping, subtotal_amount_minor, shipping_amount_minor, total_amount_minor,
        paid_amount_minor, balance_due_minor, disputed_minor, status, payment_method, payment_status, fulfillment_status)
      VALUES ('${id}', 'Buyer', '+8801711000000', 'BDT', 2, 0, ${goodsMinor(lines)}, ${deliveryMinor}, ${totalMinor},
        ${paidMinor - refundedMinor}, 0, ${disputedMinor}, 'delivered', 'stripe', 'paid', 'complete')`,
    ...lines.map((line) => `INSERT INTO order_items (id, order_id, product_id, quantity, product_name, unit_price_minor, line_subtotal_minor, discount_amount_minor, fulfillment_type, fulfilled_quantity)
      VALUES ('${id}_${line.id}', '${id}', 'goods', ${line.units}, '${line.id}', ${Math.ceil(line.netMinor / line.units)}, ${Math.ceil(line.netMinor / line.units) * line.units}, ${Math.ceil(line.netMinor / line.units) * line.units - line.netMinor}, 'ship', ${line.units})`),
    `INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status) VALUES ('${id}_paid', '${id}', ${Math.max(paidMinor, 1)}, 'BDT', 'stripe', 'full', 'succeeded')`,
    ...steps.flatMap((step, n) => {
      const key = `${id}_${n}`;
      if ("back" in step) {
        return [
          `INSERT INTO order_returns (id, order_id, status, reason, actor_type, source) VALUES ('${key}', '${id}', 'completed', 'Size', 'admin', 'admin')`,
          ...named(step.back).map(([line, count]) => `INSERT INTO order_return_lines (id, return_id, order_id, order_item_id, inventory_tracked, requested_quantity, approved_quantity, received_quantity, untracked_quantity)
            VALUES ('${key}_${line}', '${key}', '${id}', '${id}_${line}', 0, ${count}, ${count}, ${count}, ${count})`),
        ];
      }
      if ("refund" in step) {
        return [
          ...(step.external ? [] : [`INSERT INTO order_refunds (id, order_id, status, currency, amount_minor, goodwill, created_at) VALUES ('${key}', '${id}', 'refunded', 'BDT', ${step.refund}, ${step.goodwill ? 1 : 0}, ${1_000 + n})`]),
          ...named(step.names ?? {}).map(([line, count]) => `INSERT INTO order_refund_lines (id, refund_id, order_id, order_item_id, quantity) VALUES ('${key}_${line}', '${key}', '${id}', '${id}_${line}', ${count})`),
          `INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status) VALUES ('${key}_money', '${id}', ${step.refund}, 'BDT', 'stripe', 'refund', 'refunded')`,
        ];
      }
      if ("setAsideAndBack" in step) {
        const row = (rowId: string, type: string, status: string, metadata: object) => `INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status, metadata)
          VALUES ('${rowId}', '${id}', ${step.setAsideAndBack}, 'BDT', 'stripe', '${type}', '${status}', '${JSON.stringify(metadata)}')`;
        return [
          row(`${key}_late`, "full", "succeeded", { latePayment: { reason: "Order is already paid", counts: "no" } }),
          row(`${key}_late_back`, "refund", "refunded", { sourcePaymentId: `${key}_late` }),
          `INSERT INTO order_refunds (id, order_id, status, currency, amount_minor, goodwill, created_at) VALUES ('${key}', '${id}', 'refunded', 'BDT', ${step.setAsideAndBack}, ${n % 2}, ${1_000 + n})`,
          `INSERT INTO refund_attempts (id, attempt_key, refund_group_id, order_id, source_payment_id, refund_payment_id, gateway, amount_minor, currency, reason, request_hash, provider_idempotency_key, refund_reference, status)
            VALUES ('${key}_try', '${key}_try', '${key}', '${id}', '${key}_late', '${key}_late_back', 'stripe', ${step.setAsideAndBack}, 'BDT', 'late_payment', 'h', '${key}_k', '${key}_r', 'refunded')`,
        ];
      }
      return "kept" in step
        ? [`INSERT INTO order_events (id, order_id, kind, data) VALUES ('${key}', '${id}', 'refund_kept', '{"amountMinor":${step.kept},"returnedMinor":${step.kept}}')`]
        : [];
    }),
  ];
}

const OUTFIT: readonly Line[] = [{ id: "shirt", units: 1, netMinor: 80_000 }, { id: "mug", units: 1, netMinor: 50_000 }, { id: "cap", units: 1, netMinor: 30_000 }];
const KURTAS: readonly Line[] = [{ id: "kurta", units: 3, netMinor: 230_000 }, { id: "mug", units: 1, netMinor: 50_000 }];
const [shirt, mug, cap] = [{ shirt: 1 }, { mug: 1 }, { cap: 1 }];
const all = { shirt: 1, mug: 1, cap: 1 };

/** Hand-worked: a shirt of ৳800, a mug of ৳500 and a cap of ৳300, or three Kurtas for ৳2,300 (a third is no whole poisha) and a ৳500 mug. */
const CASES: ReadonlyArray<{ id: string; why: string; lines?: readonly Line[]; delivery?: number; paid?: number; steps: readonly Step[]; owed: number; giveBack?: number }> = [
  { id: "unnamed", why: "the shirt back, its 800 refunded naming nothing", steps: [{ back: shirt }, { refund: 80_000 }], owed: 0 },
  { id: "unnamed_fee", why: "700 refunded naming nothing and the 100 fee kept", steps: [{ back: shirt }, { refund: 70_000 }, { kept: 10_000 }], owed: 0 },
  { id: "provider", why: "the shirt settled in part at the provider, then the mug: its 500", steps: [{ back: shirt }, { refund: 30_000, external: true }, { refund: 50_000, names: shirt }, { back: mug }], owed: 50_000 },
  { id: "bank", why: "the shirt settled in part by the bank, then the mug: its 500", steps: [{ back: shirt }, { bankTook: 30_000 }, { refund: 50_000, names: shirt }, { back: mug }], owed: 50_000 },
  { id: "old_fee", why: "the shirt settled less a 100 fee kept, then the mug: its 500", steps: [{ back: shirt }, { refund: 70_000, names: shirt }, { kept: 10_000 }, { back: mug }], owed: 50_000 },
  { id: "kept_shirt", why: "the shirt's 800 kept, the mug refunded naming both, then the cap: its 300", steps: [{ back: shirt }, { kept: 80_000 }, { back: mug }, { refund: 50_000, names: { ...shirt, ...mug } }, { back: cap }], owed: 30_000 },
  { id: "app_refund", why: "an app refunded 800 naming nothing before the shirt came back", steps: [{ refund: 80_000 }, { back: shirt }], owed: 0 },
  { id: "goodwill", why: "300 marked goodwill, then the shirt: its whole 800", steps: [{ refund: 30_000, goodwill: true }, { back: shirt }], owed: 80_000 },
  { id: "other_item", why: "the mug refunded and still with the buyer, then the shirt: its whole 800", steps: [{ refund: 50_000, names: mug }, { back: shirt }], owed: 80_000 },
  { id: "part_named", why: "900 for shirt and mug, only the shirt back: 100 was for the mug", steps: [{ back: shirt }, { refund: 90_000, names: { ...shirt, ...mug } }], owed: 0 },
  { id: "held", why: "300 goodwill, then everything back: no more than the 1,300 the store holds", steps: [{ refund: 30_000, goodwill: true }, { back: all }], owed: 130_000 },
  { id: "held_kept", why: "and once that is kept, nothing", steps: [{ refund: 30_000, goodwill: true }, { back: all }, { kept: 130_000 }], owed: 0 },
  { id: "late_money", why: "a late 800 that never counted went back, then the shirt: its whole 800", steps: [{ setAsideAndBack: 80_000 }, { back: shirt }], owed: 80_000 },
  { id: "late_beside_mug", why: "the same beside a refund for the mug still with the buyer", steps: [{ setAsideAndBack: 80_000 }, { refund: 50_000, names: mug }, { back: shirt }], owed: 80_000 },
  { id: "with_delivery", why: "the shirt refunded with its 60 delivery, then the mug: its whole 500", delivery: 6_000, steps: [{ back: shirt }, { refund: 86_000, names: shirt }, { back: mug }], owed: 50_000 },
  { id: "with_too_much", why: "200 more than the shirt's worth: 60 of it can be delivery, 140 came off the mug", delivery: 6_000, steps: [{ back: shirt }, { refund: 100_000, names: shirt }, { back: mug }], owed: 36_000 },
  { id: "delivery_twice", why: "delivery is given back once, however many refunds include it", delivery: 6_000, steps: [{ back: shirt }, { refund: 86_000, names: shirt }, { back: mug }, { refund: 56_000, names: mug }, { back: cap }], owed: 24_000 },
  { id: "never_paid", why: "cash never collected: nothing to give back", paid: 0, steps: [{ back: shirt }], owed: 0 },
  // Delivery was 130 when it was paid and is 70 since the address moved: 60 beyond the total.
  { id: "moved", why: "nothing back: the 60", delivery: 7_000, paid: 173_000, steps: [], owed: 0, giveBack: 6_000 },
  { id: "moved_back", why: "the shirt back: its 800, and the 60 beside it", delivery: 7_000, paid: 173_000, steps: [{ back: shirt }], owed: 80_000, giveBack: 6_000 },
  { id: "moved_refunded", why: "the shirt's 800 refunded: the 60 is still the buyer's", delivery: 7_000, paid: 173_000, steps: [{ back: shirt }, { refund: 80_000, names: shirt }], owed: 0, giveBack: 6_000 },
  { id: "moved_settled", why: "and the 60 given back: nothing", delivery: 7_000, paid: 173_000, steps: [{ back: shirt }, { refund: 80_000, names: shirt }, { refund: 6_000, goodwill: true }], owed: 0 },
  { id: "moved_in_one", why: "both in one refund, then the mug: its whole 500", delivery: 7_000, paid: 173_000, steps: [{ back: shirt }, { refund: 86_000, names: shirt }, { back: mug }], owed: 50_000 },
  { id: "moved_all", why: "shirt, delivery and the 60 in one refund, then the mug: its whole 500", delivery: 7_000, paid: 173_000, steps: [{ back: shirt }, { refund: 93_000, names: shirt }, { back: mug }], owed: 50_000 },
  { id: "moved_kept", why: "a 100 fee kept on the shirt: the 60 is no part of it", delivery: 7_000, paid: 173_000, steps: [{ back: shirt }, { refund: 70_000, names: shirt }, { kept: 10_000 }], owed: 0, giveBack: 6_000 },
  { id: "moved_bank", why: "the bank gave the buyer the shirt's 800: the 60 is still theirs", delivery: 7_000, paid: 173_000, steps: [{ back: shirt }, { bankTook: 80_000 }], owed: 0, giveBack: 6_000 },
  // The same 60 beyond the total, and refunds that name items nobody sent back: unsent ones, or sent and kept.
  { id: "named_unsent", why: "the shirt's 800 refunded before it was sent: the 60 is still the buyer's", delivery: 7_000, paid: 173_000, steps: [{ refund: 80_000, names: shirt }], owed: 0, giveBack: 6_000 },
  { id: "named_late", why: "and when that shirt comes back later, it counts once", delivery: 7_000, paid: 173_000, steps: [{ refund: 80_000, names: shirt }, { back: shirt }], owed: 0, giveBack: 6_000 },
  { id: "named_beside", why: "the shirt kept, then the mug back: its 500 and the 60", delivery: 7_000, paid: 173_000, steps: [{ refund: 80_000, names: shirt }, { back: mug }], owed: 50_000, giveBack: 6_000 },
  { id: "named_part", why: "one Kurta of three refunded and kept: its 766.66", lines: KURTAS, delivery: 7_000, paid: 293_000, steps: [{ refund: 76_666, names: { kurta: 1 } }], owed: 0, giveBack: 6_000 },
  { id: "named_part_late", why: "two of three refunded and kept, one of them back later", lines: KURTAS, delivery: 7_000, paid: 293_000, steps: [{ refund: 76_666, names: { kurta: 1 } }, { refund: 76_667, names: { kurta: 1 } }, { back: { kurta: 1 } }], owed: 0, giveBack: 6_000 },
  { id: "named_less", why: "500 of the shirt's 800 refunded: only what was paid back comes off", delivery: 7_000, paid: 173_000, steps: [{ refund: 50_000, names: shirt }], owed: 0, giveBack: 6_000 },
  { id: "named_delivery", why: "the shirt and 40 more: the 40 is of the 60", delivery: 7_000, paid: 173_000, steps: [{ refund: 84_000, names: shirt }], owed: 0, giveBack: 2_000 },
  { id: "named_all", why: "the shirt, the 60 and the delivery: nothing", delivery: 7_000, paid: 173_000, steps: [{ refund: 93_000, names: shirt }], owed: 0 },
  { id: "named_goodwill", why: "the shirt, then the 60 as goodwill: nothing", delivery: 7_000, paid: 173_000, steps: [{ refund: 80_000, names: shirt }, { refund: 6_000, goodwill: true }], owed: 0 },
  { id: "goodwill_only", why: "50 of goodwill for no item is of the 60", delivery: 7_000, paid: 173_000, steps: [{ refund: 5_000, goodwill: true }], owed: 0, giveBack: 1_000 },
  { id: "named_paid_right", why: "the shirt refunded on an order paid exactly", delivery: 7_000, steps: [{ refund: 80_000, names: shirt }], owed: 0 },
  { id: "one_kurta", why: "a third of the Kurtas", lines: KURTAS, steps: [{ back: { kurta: 1 } }], owed: 76_666 },
  { id: "one_by_one", why: "three single returns add up to the line, not a poisha less", lines: KURTAS, steps: [{ back: { kurta: 1 } }, { back: { kurta: 1 } }, { back: { kurta: 1 } }], owed: 230_000 },
];

/**
 * The rule in plain numbers: goods owe the value of all that came back, less
 * the money that settled it; what was paid beyond the total goes back too,
 * less what was given back for no goods.
 */
function modelMinor(lines: readonly Line[], steps: readonly Step[], deliveryMinor = 0, paidMinor = goodsMinor(lines) + deliveryMinor): { owed: number; giveBack: number } {
  const beyondTotal = Math.max(0, paidMinor - goodsMinor(lines) - deliveryMinor);
  const value = (line: Line, units: number) => Math.floor(line.netMinor * units / line.units);
  const back = (line: Line) => steps.reduce((sum, step) => sum + ("back" in step ? step.back[line.id] ?? 0 : 0), 0);
  let [settled, held, taken, kept, beyondItems, refunded, forNamed] = [0, paidMinor, 0, 0, 0, 0, 0];
  const namedSoFar: Units = {};
  for (const step of steps) {
    if ("bankTook" in step) taken += step.bankTook;
    if ("kept" in step) kept += step.kept;
    if (!("refund" in step)) continue;
    held -= step.refund;
    refunded += step.refund;
    let [backValue, withBuyer, namedValue] = [0, 0, 0];
    const namesItems = lines.some((line) => (step.names?.[line.id] ?? 0) > 0);
    for (const line of lines) {
      const named = step.names?.[line.id] ?? 0;
      const before = namedSoFar[line.id] ?? 0;
      const cameBack = Math.min(named, Math.max(0, back(line) - before));
      backValue += value(line, before + cameBack) - value(line, before);
      withBuyer += named - cameBack;
      namedValue += value(line, before + named) - value(line, before);
      namedSoFar[line.id] = before + named;
    }
    if (!step.goodwill) settled += withBuyer > 0 ? Math.min(step.refund, backValue) : step.refund;
    // For goods all the same, though they are not back: the store keeps that much less of the total.
    if (!step.goodwill) forNamed += Math.max(0, Math.min(step.refund, namedValue) - backValue);
    if (!step.goodwill && namesItems && withBuyer === 0) beyondItems += Math.max(0, step.refund - backValue);
  }
  // What refunds gave beyond the items they name is what was paid beyond the total and the delivery, as far as the order had any.
  settled -= Math.min(beyondItems, deliveryMinor + beyondTotal);
  const returned = lines.reduce((sum, line) => sum + value(line, back(line)), 0);
  return {
    owed: Math.max(0, Math.min(returned - settled, held) - taken - kept),
    giveBack: Math.max(0, beyondTotal - (refunded + taken - Math.min(settled + taken, returned) - forNamed)),
  };
}

/** Random orders, each step of a walk as an order of its own. */
function walks(seeds: number, length: number): Array<{ id: string; lines: readonly Line[]; delivery: number; paid: number; steps: Step[] }> {
  let state = 20_261_225;
  // mulberry32: the same walks on every run and database.
  const random = (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
  return Array.from({ length: seeds }, (_, seed) => {
    const lines: Line[] = ["a", "b", "c"].map((id) => ({ id, units: 1 + random(4), netMinor: 1_000 + random(90_000) }));
    const delivery = random(3) * 6_000;
    // The address moved after it was paid: its delivery charge came down, in half of them.
    const paid = goodsMinor(lines) + delivery + random(2) * (1 + random(9_000));
    const steps: Step[] = [];
    const some = (used: (line: Line) => number): Units => Object.fromEntries(lines.map((line) => [line.id, random(line.units - used(line) + 1)] as const).filter(([, units]) => units > 0));
    const usedBy = (of: (step: Step) => Units | undefined) => (line: Line) => steps.reduce((sum, step) => sum + (of(step)?.[line.id] ?? 0), 0);
    return Array.from({ length }, (_, n) => {
      const spent = steps.reduce((sum, step) => sum + ("refund" in step ? step.refund : "bankTook" in step ? step.bankTook : 0), 0);
      const held = paid - spent;
      const { owed, giveBack } = modelMinor(lines, steps, delivery, paid);
      const amount = owed > 0 && random(2) ? Math.min(owed, held) : 1 + random(Math.max(1, held >> 1));
      const kind = random(12);
      if (kind < 3 || held <= 0) {
        const units = some(usedBy((step) => "back" in step ? step.back : undefined));
        if (Object.keys(units).length > 0) steps.push({ back: units });
      } else if (kind === 3) steps.push({ refund: amount, names: some(usedBy((step) => "refund" in step ? step.names : undefined)) });
      else if (kind === 4) steps.push({ refund: amount, ...(random(2) ? { external: true } : {}) });
      else if (kind === 5) steps.push({ refund: amount, goodwill: true });
      else if (kind === 6) steps.push({ bankTook: amount });
      else if (kind === 8) steps.push({ setAsideAndBack: amount });
      else if (kind === 9) {
        if (giveBack > 0) steps.push({ refund: giveBack, goodwill: true });
      } else if (kind > 9) {
        // Items refunded at their value, back or not.
        const already = usedBy((step) => "refund" in step ? step.names : undefined);
        const names = some(already);
        const worth = lines.reduce((sum, line) => sum + Math.floor(line.netMinor * (already(line) + (names[line.id] ?? 0)) / line.units) - Math.floor(line.netMinor * already(line) / line.units), 0);
        if (worth > 0 && worth <= held) steps.push({ refund: worth, names });
      }
      else if (owed > 0) steps.push({ kept: owed });
      return { id: `walk_${seed}_${n}`, lines, delivery, paid, steps: [...steps] };
    });
  }).flat();
}

const WALKS = walks(25, 8);

export const RETURN_OWED_STATEMENTS: readonly string[] = [
  "INSERT INTO products (id, name, slug, price_minor) VALUES ('goods', 'Goods', 'goods', 80000)",
  ...CASES.flatMap(({ id, lines, delivery, steps, paid }) => orderStatements(id, lines ?? OUTFIT, steps, delivery, paid)),
];
export const RETURN_WALK_STATEMENTS: readonly string[] = [
  RETURN_OWED_STATEMENTS[0]!,
  ...WALKS.flatMap(({ id, lines, delivery, paid, steps }) => orderStatements(id, lines, steps, delivery, paid)),
];

export async function assertReturnOwedEverywhere(db: Database): Promise<void> {
  for (const { id } of CASES) for (const mark of markMoneyOwedBack(db, id)) await mark;
  const due = async (view?: "money_to_return") => new Map((await listOrders(db, { limit: 50, ...(view ? { view } : {}) })).orders.map((order) => [order.id, order.refundDue]));
  const owing = CASES.filter(({ owed }) => owed > 0);
  const giving = CASES.filter(({ giveBack }) => giveBack);
  const listed = await due();
  for (const { id, why, lines, delivery, steps, owed, paid, giveBack = 0 } of CASES) {
    expect(listed.get(id), why).toBe(owed / 100);
    expect(await getOrderDetails(db, id), why).toMatchObject({ refundDue: owed / 100, overpaid: giveBack / 100 });
    if (paid !== 0) expect(modelMinor(lines ?? OUTFIT, steps, delivery, paid), why).toEqual({ owed, giveBack });
  }
  expect([...(await due("money_to_return")).keys()].sort()).toEqual([...new Set([...owing, ...giving].map(({ id }) => id))].sort());

  // The cash of an order whose goods are back already is collected after all: the return owes again.
  await db.update(orders).set({ paidAmountMinor: 160_000 }).where(sql`${orders.id} = 'never_paid'`);
  expect((await due("money_to_return")).get("never_paid")).toBe(800);

  for (const { id, owed } of owing) {
    expect(await keepOwedRefund(db, id, null), id).toEqual({ keptMinor: owed, replayed: false });
    expect((await getOrderDetails(db, id))?.refundDue, id).toBe(0);
  }
  // Keeping what is owed for goods keeps nothing paid beyond the total.
  expect([...(await due("money_to_return")).keys()].sort()).toEqual(["never_paid", ...giving.map(({ id }) => id)].sort());
}

export async function assertReturnWalks(db: Database): Promise<void> {
  const read = await db.select({ id: orders.id, owedMinor: returnOwedMinorSql(), beyondMinor: beyondTotalMinorSql(), owes: owesMoneyBackSql() }).from(orders).orderBy(asc(orders.id));
  const owed = new Map(read.map((row) => [row.id, { owed: row.owedMinor, giveBack: row.beyondMinor, owes: row.owes }]));
  let [owing, giving] = [0, 0];
  for (const { id, lines, delivery, paid, steps } of WALKS) {
    const expected = modelMinor(lines, steps, delivery, paid);
    if (expected.owed > 0) owing += 1;
    if (expected.giveBack > 0) giving += 1;
    expect(owed.get(id), `${id} ${JSON.stringify({ lines, delivery, paid, steps })}`).toEqual({ ...expected, owes: expected.owed > 0 || expected.giveBack > 0 ? 1 : 0 });
  }
  // The walks do reach debts, not only settled orders.
  expect(owing).toBeGreaterThan(WALKS.length / 5);
  expect(giving).toBeGreaterThan(WALKS.length / 10);
}
