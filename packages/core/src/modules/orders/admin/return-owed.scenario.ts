// Test-only: what a store owes for returned goods, by hand and against a plain
// model of the rule. The order list, the order page, Money to return and
// "Keep the rest" must all give the same sum, on SQLite
// (return-owed.d1.test.ts) and PostgreSQL (return-owed.postgres-native.test.ts).
import { asc, sql } from "drizzle-orm";
import { expect } from "vitest";
import { orders } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { refundLineValueMinor, refundOfNamedUnits } from "@scalius/shared/refund-line-value";
import { beyondTotalMinorSql, markMoneyOwedBack, owesLessForReturnedGoods, owesMoneyBackSql, returnOwedMinorSql, writeOrderRows } from "../../order-kernel";
import { processRefund, recordOrderPayment } from "../../payments";
import { getOrderDetails } from "./detail";
import { listOrders } from "./list";
import { keepOwedRefund } from "./refund-kept";

interface Line { id: string; units: number; netMinor: number }
type Units = Partial<Record<string, number>>;
/** What happened to an order after it was paid, in this order. */
type Step =
  | { back: Units }
  /** `unsent`: of the units it names, those that had not left the store. */
  | { refund: number; names?: Units; unsent?: Units; goodwill?: true; external?: true }
  /** Money that came late and never counted for the order (set aside), and all of it going back. */
  | { setAsideAndBack: number }
  | { bankTook: number }
  | { kept: number };

type RefundStep = Extract<Step, { refund: number }>;

const goodsMinor = (lines: readonly Line[]) => lines.reduce((sum, line) => sum + line.netMinor, 0);

const attempt = (orderId: string, key: string, source: string, money: string, amountMinor: number) =>
  `INSERT INTO refund_attempts (id, attempt_key, refund_group_id, order_id, source_payment_id, refund_payment_id, gateway, amount_minor, currency, reason, request_hash, provider_idempotency_key, refund_reference, status)
    VALUES ('${key}_try', '${key}_try', '${key}', '${orderId}', '${source}', '${money}', 'stripe', ${amountMinor}, 'BDT', 'x', 'h', '${key}_k', '${key}_r', 'refunded')`;

/** Units of the line that left the store: all but those refunded before they did. */
const sentUnits = (line: Line, steps: readonly Step[]) => steps.reduce((sum, step) => sum - ("refund" in step ? step.unsent?.[line.id] ?? 0 : 0), line.units);

/** Units owed of those back: none a refund was for, and only as far as the buyer paid for more units than they have. */
const owedUnits = (line: Line, sent: number, was: { back: number; off: number; forBack: number }) =>
  Math.min(Math.max(0, line.units - was.off - (sent - was.back)), Math.max(0, was.back - was.forBack));

/** What each step's refund does to the units it names, decided as it was made (`refundOfNamedUnits`): they are cheaper, or off the order. */
interface RefundOfUnits { cheaper: boolean; off: Units; forBack: Units; lowered: Units }
function refundLinesOf(lines: readonly Line[], steps: readonly Step[], paidMinor: number): RefundOfUnits[] {
  const [back, off, forBack, lowered, cheaper]: Units[] = [{}, {}, {}, {}, {}];
  const add = (to: Units, id: string, count: number) => { to[id] = (to[id] ?? 0) + count; };
  let held = paidMinor;
  return steps.map((step, n) => {
    const made: RefundOfUnits = { cheaper: false, off: {}, forBack: {}, lowered: {} };
    if ("back" in step) for (const [id, count] of Object.entries(step.back)) add(back!, id, count!);
    if ("bankTook" in step) held -= step.bankTook;
    if (!("refund" in step)) return made;
    const named = lines.filter((line) => (step.names?.[line.id] ?? 0) > 0).map((line) => {
      const units = step.names![line.id]!;
      const was = { back: back![line.id] ?? 0, off: off![line.id] ?? 0, forBack: forBack![line.id] ?? 0 };
      const cost = (of: number, loweredMinor = lowered![line.id] ?? 0) => refundLineValueMinor({ quantity: line.units, lineSubtotalMinor: line.netMinor, refundedQuantity: was.off, loweredMinor, loweredQuantity: cheaper![line.id] ?? 0 }, of, true);
      const isBack = Math.min(units, owedUnits(line, sentUnits(line, steps.slice(0, n + 1)), was));
      return { id: line.id, units, costMinor: cost(units), fullMinor: cost(units, 0), backMinor: cost(isBack), backFullMinor: cost(isBack, 0), back: isBack, left: 0 };
    });
    const { priceReduction } = refundOfNamedUnits(named, step.refund, held, "USD");
    held -= step.refund;
    // Less than they cost: first for the units that are back, and the others cheaper by their shares of the rest.
    const rest = Math.max(0, step.refund - named.reduce((sum, line) => sum + line.backMinor, 0));
    const others = named.reduce((sum, line) => sum + line.costMinor - line.backMinor, 0);
    let [cost, given] = [0, 0];
    for (const line of named) {
      cost += line.costMinor - line.backMinor;
      const through = priceReduction ? Math.floor(rest * cost / others) : 0;
      made.lowered[line.id] = priceReduction ? through - given + line.backMinor - line.backFullMinor : line.costMinor - line.fullMinor;
      given = through;
      made.forBack[line.id] = line.back;
      made.off[line.id] = priceReduction ? line.back : line.units;
      add(off!, line.id, made.off[line.id]!);
      add(cheaper!, line.id, line.units - made.off[line.id]!);
      add(forBack!, line.id, line.back);
      add(lowered!, line.id, made.lowered[line.id]!);
    }
    return { ...made, cheaper: priceReduction };
  });
}

/** One order of these lines, all paid, and the steps after. */
function orderStatements(id: string, lines: readonly Line[], steps: readonly Step[], deliveryMinor = 0, paidMinor = goodsMinor(lines) + deliveryMinor): string[] {
  const totalMinor = goodsMinor(lines) + deliveryMinor;
  const refundedMinor = steps.reduce((sum, step) => sum + ("refund" in step ? step.refund : 0), 0);
  const disputedMinor = steps.reduce((sum, step) => sum + ("bankTook" in step ? step.bankTook : 0), 0);
  const named = (units: Units) => Object.entries(units).filter(([, count]) => count! > 0);
  const notForgiven = notForgivenMinor(lines, steps, deliveryMinor, paidMinor);
  const refundLines = refundLinesOf(lines, steps, paidMinor);
  return [
    `INSERT INTO orders (id, customer_name, customer_phone, currency_code, currency_decimal_places, requires_shipping, subtotal_amount_minor, shipping_amount_minor, total_amount_minor,
        paid_amount_minor, balance_due_minor, disputed_minor, status, payment_method, payment_status, fulfillment_status)
      VALUES ('${id}', 'Buyer', '+8801711000000', 'BDT', 2, 0, ${goodsMinor(lines)}, ${deliveryMinor}, ${totalMinor},
        ${paidMinor - refundedMinor}, 0, ${disputedMinor}, 'delivered', 'stripe', 'paid', 'complete')`,
    ...lines.map((line) => `INSERT INTO order_items (id, order_id, product_id, quantity, product_name, unit_price_minor, line_subtotal_minor, discount_amount_minor, fulfillment_type, fulfilled_quantity)
      VALUES ('${id}_${line.id}', '${id}', 'goods', ${line.units}, '${line.id}', ${Math.ceil(line.netMinor / line.units)}, ${Math.ceil(line.netMinor / line.units) * line.units}, ${Math.ceil(line.netMinor / line.units) * line.units - line.netMinor}, 'ship', ${sentUnits(line, steps)})`),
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
          ...(step.external ? [] : [`INSERT INTO order_refunds (id, order_id, status, currency, amount_minor, goodwill, price_reduction, created_at) VALUES ('${key}', '${id}', 'refunded', 'BDT', ${step.refund}, ${step.goodwill ? 1 : 0}, ${refundLines[n]!.cheaper ? 1 : 0}, ${1_000 + n})`]),
          ...named(step.names ?? {}).map(([line, count]) => `INSERT INTO order_refund_lines (id, refund_id, order_id, order_item_id, quantity, back_quantity, lowered_minor) VALUES ('${key}_${line}', '${key}', '${id}', '${id}_${line}', ${count}, ${refundLines[n]!.forBack[line] ?? 0}, ${refundLines[n]!.lowered[line] ?? 0})`),
          `INSERT INTO order_payments (id, order_id, amount_minor, not_forgiven_minor, currency, payment_method, payment_type, status) VALUES ('${key}_money', '${id}', ${step.refund}, ${notForgiven[n]}, 'BDT', 'stripe', 'refund', 'refunded')`,
          ...(step.external ? [] : [attempt(id, key, `${id}_paid`, `${key}_money`, step.refund)]),
        ];
      }
      if ("setAsideAndBack" in step) {
        const row = (rowId: string, type: string, status: string, metadata: object) => `INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status, metadata)
          VALUES ('${rowId}', '${id}', ${step.setAsideAndBack}, 'BDT', 'stripe', '${type}', '${status}', '${JSON.stringify(metadata)}')`;
        return [
          row(`${key}_late`, "full", "succeeded", { latePayment: { reason: "Order is already paid", counts: "no" } }),
          row(`${key}_late_back`, "refund", "refunded", { sourcePaymentId: `${key}_late` }),
          `INSERT INTO order_refunds (id, order_id, status, currency, amount_minor, goodwill, created_at) VALUES ('${key}', '${id}', 'refunded', 'BDT', ${step.setAsideAndBack}, ${n % 2}, ${1_000 + n})`,
          attempt(id, key, `${key}_late`, `${key}_late_back`, step.setAsideAndBack),
        ];
      }
      return "kept" in step
        ? [`INSERT INTO order_events (id, order_id, kind, data, created_at) VALUES ('${key}', '${id}', 'refund_kept', '{"amountMinor":${step.kept},"returnedMinor":${step.kept}}', ${1_000 + n})`]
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
  { id: "fee_then_rest", why: "100 short for the shirt, then that 100 with the mug's 500: nothing, and no delivery", delivery: 6_000, steps: [{ back: { shirt: 1, mug: 1 } }, { refund: 70_000, names: shirt }, { refund: 60_000, names: mug }], owed: 0 },
  { id: "fee_rest_delivery", why: "and the 60 of delivery too: nothing, then the cap: its whole 300", delivery: 6_000, steps: [{ back: { shirt: 1, mug: 1 } }, { refund: 70_000, names: shirt }, { refund: 66_000, names: mug }, { back: cap }], owed: 30_000 },
  { id: "fee_kept_delivery", why: "the 100 kept first: the 60 beside the mug is delivery", delivery: 6_000, steps: [{ back: { shirt: 1, mug: 1 } }, { refund: 70_000, names: shirt }, { kept: 10_000 }, { refund: 56_000, names: mug }, { back: cap }], owed: 30_000 },
  { id: "fee_after_delivery", why: "delivery given back with the shirt, then 100 short for the mug: that 100", delivery: 6_000, steps: [{ back: { shirt: 1, mug: 1 } }, { refund: 86_000, names: shirt }, { refund: 40_000, names: mug }], owed: 10_000 },
  // A limit, written down: nobody can tell what a bank's money was for, so it makes up for no fee, and the 60 beside the mug does.
  { id: "fee_bank_delivery", why: "100 short for the shirt, 100 taken by the bank, the mug with its delivery, then the cap: 240 of its 300", delivery: 6_000, steps: [{ back: { shirt: 1, mug: 1 } }, { refund: 70_000, names: shirt }, { bankTook: 10_000 }, { refund: 56_000, names: mug }, { back: cap }], owed: 24_000 },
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
  { id: "moved_unnamed", why: "the 60 given back naming nothing, 100 of goodwill, then the shirt: its whole 800", delivery: 7_000, paid: 173_000, steps: [{ refund: 6_000 }, { refund: 10_000, goodwill: true }, { back: shirt }], owed: 80_000 },
  { id: "goodwill_only", why: "50 of goodwill for no item is of the 60", delivery: 7_000, paid: 173_000, steps: [{ refund: 5_000, goodwill: true }], owed: 0, giveBack: 1_000 },
  { id: "named_paid_right", why: "the shirt refunded on an order paid exactly", delivery: 7_000, steps: [{ refund: 80_000, names: shirt }], owed: 0 },
  { id: "unsent_then_back", why: "one Kurta of three refunded before it left, then the other two sent and back: both are owed", lines: KURTAS, steps: [{ refund: 76_666, names: { kurta: 1 }, unsent: { kurta: 1 } }, { back: { kurta: 2 } }], owed: 153_334 },
  { id: "unsent_and_back", why: "and one of them refunded since: the other", lines: KURTAS, steps: [{ refund: 76_666, names: { kurta: 1 }, unsent: { kurta: 1 } }, { back: { kurta: 2 } }, { refund: 76_667, names: { kurta: 1 } }], owed: 76_667 },
  { id: "one_kurta", why: "a third of the Kurtas", lines: KURTAS, steps: [{ back: { kurta: 1 } }], owed: 76_666 },
  { id: "one_by_one", why: "three single returns add up to the line, not a poisha less", lines: KURTAS, steps: [{ back: { kurta: 1 } }, { back: { kurta: 1 } }, { back: { kurta: 1 } }], owed: 230_000 },
];

/**
 * The rule in plain numbers. A refund is for the goods it names, else for
 * those back and not paid for; what it gives beyond them returns money paid
 * beyond the total first. The rest settles returned goods, less gifts and
 * the delivery given back beside items: that is only what is left once it made
 * up for what refunds before fell short of, less what was kept or paid naming
 * nothing by then. A unit that came back is owed unless
 * a refund was for it, and only as far as the buyer paid for more units than
 * they have. A bank's money settles goods first.
 */
function modelMinor(lines: readonly Line[], steps: readonly Step[], deliveryMinor = 0, paidMinor = goodsMinor(lines) + deliveryMinor, notForgiven = notForgivenMinor(lines, steps, deliveryMinor, paidMinor)): { owed: number; giveBack: number } {
  const value = (line: Line, units: number) => Math.floor(line.netMinor * units / line.units);
  const back = (line: Line) => steps.reduce((sum, step) => sum + ("back" in step ? step.back[line.id] ?? 0 : 0), 0);
  let [settled, held, taken, kept, besideItems, short, asDelivery, beyond] = [0, paidMinor, 0, 0, 0, 0, 0, paidMinor - goodsMinor(lines) - deliveryMinor];
  const madeOf = refundLinesOf(lines, steps, paidMinor);
  const sum = (pick: (step: RefundStep, made: RefundOfUnits) => number | undefined) => steps.reduce((total, step, n) => total + ("refund" in step ? pick(step, madeOf[n]!) ?? 0 : 0), 0);
  const offOrder = (line: Line) => sum((_step, made) => made.off[line.id]);
  /** Units price reductions named, of those still on the order. */
  const cheaperUnits = (line: Line) => Math.min(line.units - offOrder(line), sum((step, made) => (step.names?.[line.id] ?? 0) - (made.off[line.id] ?? 0)));
  /** Of the units back, those a refund was for: all but the ones owed. */
  const paidBack = Object.fromEntries(lines.map((line) => {
    return [line.id, back(line) - owedUnits(line, sentUnits(line, steps), { back: back(line), off: offOrder(line), forBack: sum((_step, made) => made.forBack[line.id]) })];
  }));
  const offBefore: Units = {};
  const forBackBefore: Units = {};
  /** Units refunds took off the order so far, and what those that never came back were worth among them. */
  const goneBefore: Units = {};
  const away: Units = {};
  /** What refunds of whole units still take of the reductions they had: from the earliest. */
  const reductionsGone = Object.fromEntries(lines.map((line) => [line.id, -sum((_step, made) => Math.min(0, made.lowered[line.id] ?? 0))]));
  for (const [n, step] of steps.entries()) {
    if ("bankTook" in step) taken += step.bankTook;
    if ("kept" in step) { kept += step.kept; short -= step.kept; }
    if (!("refund" in step)) continue;
    held -= step.refund;
    beyond -= notForgiven[n]!;
    const made = madeOf[n]!;
    let letOff = step.refund - notForgiven[n]!;
    let [backValue, withBuyer] = [0, 0];
    for (const line of lines) {
      const named = step.names?.[line.id] ?? 0;
      if (named === 0) continue;
      const lowered = made.lowered[line.id] ?? 0;
      const off = made.off[line.id] ?? 0;
      // Of the units paid back, first those whose refund was made for them; then the earliest others.
      const forBack = made.forBack[line.id] ?? 0;
      // The units of a line are worth what they are in the order refunds took them off.
      const start = goneBefore[line.id] ?? 0;
      let at = start;
      for (const [units, before, first] of [
        [forBack, forBackBefore, 0],
        [off - forBack, offBefore, sum((_step, each) => each.forBack[line.id])],
      ] as const) {
        const from = first + (before[line.id] ?? 0);
        const cameBack = Math.min(units, Math.max(0, paidBack[line.id]! - from));
        backValue += value(line, at + cameBack) - value(line, at);
        at += cameBack;
        withBuyer -= cameBack;
        before[line.id] = (before[line.id] ?? 0) + units;
      }
      goneBefore[line.id] = start + off;
      away[line.id] = (away[line.id] ?? 0) + value(line, start + off) - value(line, at);
      withBuyer += named;
      if (lowered > 0) {
        const gone = Math.min(lowered, reductionsGone[line.id]!);
        reductionsGone[line.id]! -= gone;
        letOff -= gone;
        // The owed units' share of what is left of it.
        const [owed, units] = [back(line) - paidBack[line.id]!, cheaperUnits(line)];
        backValue += owed < units ? Math.floor((lowered - gone) * owed / units) : lowered - gone;
      } else letOff -= lowered; // The reductions its units had went back with them.
    }
    letOff = Math.max(0, letOff);
    if (step.goodwill) continue;
    settled += withBuyer > 0 ? Math.min(letOff, backValue) : letOff;
    const names = Object.values(step.names ?? {}).some((units) => units! > 0);
    if (!names) short -= step.external ? 0 : letOff;
    else short += Math.max(0, backValue - letOff);
    if (names && withBuyer === 0) besideItems += Math.max(0, letOff - backValue);
    asDelivery = Math.max(asDelivery, besideItems - Math.max(0, short));
  }
  settled -= Math.min(asDelivery, deliveryMinor);
  const returned = lines.reduce((sum, line) => sum + (back(line) > 0 ? value(line, (goneBefore[line.id] ?? 0) + back(line) - paidBack[line.id]!) - (away[line.id] ?? 0) : 0), 0);
  const goods = Math.min(returned - settled, held) - kept;
  return { owed: Math.max(0, goods - taken), giveBack: Math.max(0, Math.min(beyond - Math.max(0, taken - Math.max(0, goods)), held - Math.max(goods, taken))) };
}

/** What more units cost the buyer after these steps. */
function costOf(lines: readonly Line[], steps: readonly Step[], paidMinor: number, names: Units): number {
  const madeOf = refundLinesOf(lines, steps, paidMinor);
  return lines.reduce((sum, line) => {
    const before = (pick: (step: RefundStep, made: RefundOfUnits) => number | undefined) => steps.reduce((total, step, n) => total + ("refund" in step ? pick(step, madeOf[n]!) ?? 0 : 0), 0);
    return sum + refundLineValueMinor({
      quantity: line.units, lineSubtotalMinor: line.netMinor, refundedQuantity: before((_step, made) => made.off[line.id]), loweredMinor: before((_step, made) => made.lowered[line.id]),
      loweredQuantity: before((step, made) => (step.names?.[line.id] ?? 0) - (made.off[line.id] ?? 0)),
    }, names[line.id] ?? 0, true);
  }, 0);
}

/** Of each step's refund, the money the order did not cost: decided as it was made, from what was owed just before. */
function notForgivenMinor(lines: readonly Line[], steps: readonly Step[], deliveryMinor: number, paidMinor: number): number[] {
  const parts: number[] = [];
  for (const [n, step] of steps.entries()) {
    if (!("refund" in step)) { parts.push(0); continue; }
    const { owed, giveBack } = modelMinor(lines, steps.slice(0, n), deliveryMinor, paidMinor, parts);
    const named = lines.some((line) => (step.names?.[line.id] ?? 0) > 0);
    const worth = costOf(lines, steps.slice(0, n), paidMinor, step.names ?? {});
    parts.push(Math.min(giveBack, step.goodwill ? step.refund : Math.max(0, step.refund - (named ? worth : owed))));
  }
  return parts;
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
    const backSoFar = usedBy((step) => "back" in step ? step.back : undefined);
    /** Units refunds took off the order: one only made cheaper may be named again. */
    const namedSoFar = (line: Line) => refundLinesOf(lines, steps, paid).reduce((sum, made) => sum + (made.off[line.id] ?? 0), 0);
    const unsentSoFar = usedBy((step) => "refund" in step ? step.unsent : undefined);
    /** Some of the named units had not left, of those that neither came back nor are with the buyer. */
    const unsentOf = (names: Units): Units => Object.fromEntries(lines.map((line) => {
      const gone = Math.max(backSoFar(line), namedSoFar(line) - unsentSoFar(line), 0);
      return [line.id, random(1 + Math.max(0, Math.min(names[line.id] ?? 0, line.units - gone - unsentSoFar(line))))];
    }));
    return Array.from({ length }, (_, n) => {
      const spent = steps.reduce((sum, step) => sum + ("refund" in step ? step.refund : "bankTook" in step ? step.bankTook : 0), 0);
      const held = paid - spent;
      const { owed, giveBack } = modelMinor(lines, steps, delivery, paid);
      const amount = owed > 0 && random(2) ? Math.min(owed, held) : 1 + random(Math.max(1, held >> 1));
      const kind = random(12);
      if (kind < 3 || held <= 0) {
        const units = some((line) => backSoFar(line) + unsentSoFar(line));
        if (Object.keys(units).length > 0) steps.push({ back: units });
      } else if (kind === 3) {
        const names = some(namedSoFar);
        steps.push({ refund: amount, names, unsent: unsentOf(names) });
      } else if (kind === 4) steps.push({ refund: amount, ...(random(2) ? { external: true } : {}) });
      else if (kind === 5) steps.push({ refund: amount, goodwill: true });
      else if (kind === 6) steps.push({ bankTook: amount });
      else if (kind === 8) steps.push({ setAsideAndBack: amount });
      else if (kind === 9) {
        if (giveBack > 0) steps.push({ refund: giveBack, goodwill: true });
      } else if (kind > 9) {
        // Items refunded at their value, back or not.
        const names = some(namedSoFar);
        const worth = costOf(lines, steps, paid, names);
        if (worth > 0 && worth <= held) steps.push({ refund: worth, names, unsent: unsentOf(names) });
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
  for (const { id } of CASES) await writeOrderRows(db, id, markMoneyOwedBack(db, id));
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

  // The list says how much goes back, not only that some does.
  const amounts = new Map((await listOrders(db, { limit: 50, view: "money_to_return" })).orders.map((order) => [order.id, order.moneyToReturn]));
  for (const { id, why, owed, giveBack = 0 } of [...owing, ...giving]) expect(amounts.get(id), why).toBe((owed + giveBack) / 100);
  expect((await listOrders(db, { limit: 1 })).orders[0]).not.toHaveProperty("moneyToReturn");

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

/** Part of a deposit back (it is owed again), the rest paid, a gift, and one of two 500 items back: its whole 500, through the store's own writes. */
export async function assertDepositPartSettlesNoGoods(db: Database, run: (statement: string) => Promise<unknown>): Promise<void> {
  await run("INSERT INTO products (id, name, slug, price_minor) VALUES ('tea', 'Tea', 'tea', 50000)");
  await run(`INSERT INTO orders (id, customer_name, customer_phone, currency_code, currency_decimal_places, requires_shipping, subtotal_amount_minor, total_amount_minor,
      status, payment_method, payment_status, paid_amount_minor, balance_due_minor, fulfillment_status)
    VALUES ('deposit', 'Buyer', '+8801711000000', 'BDT', 2, 0, 100000, 100000, 'delivered', 'cod', 'unpaid', 0, 100000, 'complete')`);
  await run(`INSERT INTO order_items (id, order_id, product_id, quantity, product_name, unit_price_minor, line_subtotal_minor, fulfillment_type, fulfilled_quantity)
    VALUES ('deposit_tea', 'deposit', 'tea', 2, 'Tea', 50000, 100000, 'ship', 2)`);
  const pay = (amountMinor: number, requestKey: string) => recordOrderPayment(db, { orderId: "deposit", amountMinor, via: "bank_transfer", recordedBy: "staff", requestKey });
  const refund = (amountMinor: number, requestKey: string, goodwill = false) =>
    processRefund(db, { orderId: "deposit", amountMinor, reason: "x", manualSettlementConfirmed: true, requestKey, ...(goodwill ? { goodwill } : {}) });
  await pay(30_000, "deposit-in");
  await refund(10_000, "deposit-part-back");
  await pay(80_000, "deposit-rest");
  await refund(5_000, "deposit-gift", true);
  await run("INSERT INTO order_returns (id, order_id, status, reason, actor_type, source) VALUES ('deposit_back', 'deposit', 'completed', 'Size', 'admin', 'admin')");
  await run(`INSERT INTO order_return_lines (id, return_id, order_id, order_item_id, inventory_tracked, requested_quantity, approved_quantity, received_quantity, untracked_quantity)
    VALUES ('deposit_back_tea', 'deposit_back', 'deposit', 'deposit_tea', 0, 1, 1, 1, 1)`);
  expect(await getOrderDetails(db, "deposit")).toMatchObject({ paidAmount: 950, balanceDue: 0, refundDue: 500, overpaid: 0 });
}

/** An invoice of 1,000 in two items, `paid` of it, one item of 500 back: what is due and what goes back, on every surface. */
const PART_PAID_RETURNS = [
  { id: "paid_none", paid: 0, due: 500, back: 0, status: "unpaid" },
  { id: "paid_some", paid: 10_000, due: 400, back: 0, status: "partial" },
  { id: "paid_half", paid: 50_000, due: 0, back: 0, status: "paid" },
  { id: "paid_most", paid: 90_000, due: 0, back: 400, status: "paid" },
  { id: "paid_all", paid: 100_000, due: 0, back: 500, status: "paid" },
] as const;

export async function assertReturnLowersDue(db: Database, run: (statement: string) => Promise<unknown>): Promise<void> {
  await run("INSERT INTO products (id, name, slug, price_minor) VALUES ('tea', 'Tea', 'tea', 50000)");
  for (const { id, paid, due, back, status } of PART_PAID_RETURNS) {
    await run(`INSERT INTO orders (id, customer_name, customer_phone, currency_code, currency_decimal_places, requires_shipping, subtotal_amount_minor, total_amount_minor,
        status, payment_method, payment_status, paid_amount_minor, balance_due_minor, payment_terms_days, payment_due_at, fulfillment_status)
      VALUES ('${id}', 'Buyer', '+8801711000000', 'BDT', 2, 0, 100000, 100000, 'delivered', 'manual', 'unpaid', 0, 100000, 30, 4000000000, 'complete')`);
    await run(`INSERT INTO order_items (id, order_id, product_id, quantity, product_name, unit_price_minor, line_subtotal_minor, fulfillment_type, fulfilled_quantity)
      VALUES ('${id}_tea', '${id}', 'tea', 2, 'Tea', 50000, 100000, 'ship', 2)`);
    if (paid > 0) await recordOrderPayment(db, { orderId: id, amountMinor: paid, via: "bank_transfer", recordedBy: "staff", requestKey: `part-${id}` });
    await run(`INSERT INTO order_returns (id, order_id, status, reason, actor_type, source) VALUES ('${id}_back', '${id}', 'completed', 'Size', 'admin', 'admin')`);
    await run(`INSERT INTO order_return_lines (id, return_id, order_id, order_item_id, inventory_tracked, requested_quantity, approved_quantity, received_quantity, untracked_quantity)
      VALUES ('${id}_back_tea', '${id}_back', '${id}', '${id}_tea', 0, 1, 1, 1, 1)`);
    await owesLessForReturnedGoods(db, id);
    await writeOrderRows(db, id, markMoneyOwedBack(db, id));
    expect(await getOrderDetails(db, id), id).toMatchObject({ balanceDue: due, refundDue: back, overpaid: 0, paymentStatus: status });
  }
  // The rest paid settles it: nothing is asked again, nothing goes back.
  await recordOrderPayment(db, { orderId: "paid_some", amountMinor: 40_000, via: "cash", recordedBy: "staff", requestKey: "part-rest" });
  expect(await getOrderDetails(db, "paid_some")).toMatchObject({ balanceDue: 0, refundDue: 0, overpaid: 0, paymentStatus: "paid" });
  // What was owed back goes back, and that is all.
  await processRefund(db, { orderId: "paid_most", amountMinor: 40_000, reason: "x", manualSettlementConfirmed: true, requestKey: "part-back", lines: [{ orderItemId: "paid_most_tea", quantity: 1 }] });
  expect(await getOrderDetails(db, "paid_most")).toMatchObject({ paidAmount: 500, balanceDue: 0, refundDue: 0, overpaid: 0 });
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
  expect(giving).toBeGreaterThan(WALKS.length / 15);
}
