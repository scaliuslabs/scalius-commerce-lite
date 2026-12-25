// Test-only: a line whose price does not divide into its units gives back its whole price and no poisha less or
// more, and a rest no cash can pay is settled, on SQLite (last-poisha.d1.test.ts) and PostgreSQL
// (return-owed.postgres-native.test.ts).
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { getOrderDetails } from "./detail";
import { listOrders } from "./list";
import { processRefund } from "../../payments/refund-service";
import { gateway, refundedUnitsOrder, send, sendBack } from "../../fulfilment/refunded-units.scenario";

type Open = (sql: string) => Promise<unknown>;
const PRICE = 50_000;
const DELIVERY = 6_000;

/** An order of kurtas alone, paid in full by a gateway, `off` taken off the line. */
async function place(open: Open, id: string, units: number, off: number, delivery = DELIVERY) {
  const net = units * PRICE - off;
  await open(refundedUnitsOrder(id, { kurta: units }));
  await open(`UPDATE order_items SET discount_amount_minor = ${off} WHERE order_id = '${id}';
    UPDATE orders SET discount_amount_minor = ${off}, shipping_amount_minor = ${delivery}, total_amount_minor = ${net + delivery}, paid_amount_minor = ${net + delivery} WHERE id = '${id}';
    UPDATE order_payments SET amount_minor = ${net + delivery} WHERE order_id = '${id}'`);
  return net;
}
/** Refunds in one second are read in the order they were made. */
const later = (open: Open, id: string) => open(`UPDATE order_refunds SET created_at = created_at - 10, updated_at = updated_at - 10 WHERE order_id = '${id}'`);
const refund = (db: Database, id: string, amountMinor: number, units: number) => processRefund(db, {
  orderId: id, amountMinor, reason: "Size", requestKey: crypto.randomUUID(), manualSettlementConfirmed: true,
  ...(units > 0 ? { lines: [{ orderItemId: `${id}_kurta`, quantity: units }] } : {}),
}, undefined, gateway.providers);
const owed = async (db: Database, id: string) => {
  const page = (await getOrderDetails(db, id))!;
  const [listed] = (await listOrders(db, { ids: [id], view: "money_to_return" })).orders;
  return { page: Math.round(page.refundDue * 100), toReturn: Math.round(page.moneyToReturn! * 100), listed: listed ? Math.round(listed.moneyToReturn! * 100) : null };
};
const nothing = { page: 0, toReturn: 0, listed: null };
const all = (minor: number) => minor > 0 ? { page: minor, toReturn: minor, listed: minor } : nothing;

/** Units refunded before they leave and units that come back, in any order and number: after each step what is owed is the price of the units off the order less what was given back for them. */
export async function assertLineGivesBackItsWholePrice(db: Database, open: Open, { seed, count }: { seed: number; count: number }): Promise<void> {
  let state = seed;
  const random = (below: number) => { state = state * 48_271 % 2_147_483_647; return state % below; };
  let unsentFirst = 0;
  for (let n = 0; n < count; n += 1) {
    const id = `split_${seed}_${n}`;
    const units = 2 + random(4);
    const net = await place(open, id, units, 1 + random(9_000), random(2) ? DELIVERY : 0);
    const worth = (of: number) => Math.floor(net * of / units);
    let [left, sent, named, given] = [units, 0, 0, 0];
    const give = async (of: number) => {
      const minor = worth(named + of) - worth(named);
      await refund(db, id, minor, of);
      await later(open, id);
      named += of;
      given += minor;
    };
    while (left > 0) {
      const of = 1 + random(left);
      if (random(2) && of < units) { await give(of); if (sent === 0) unsentFirst += 1; } else { await send(db, id, { kurta: of }); sent += of; }
      left -= of;
      if (given >= net) break;
    }
    if (sent === 0) continue;
    await open(`UPDATE orders SET status = 'delivered' WHERE id = '${id}'`);
    let [back, off] = [0, named];
    const log = [`${units} for ${net}, ${named} refunded unsent`];
    while (back < sent || off > named) {
      if (off > named && (back === sent || random(2))) { const of = 1 + random(off - named); await give(of); log.push(`refund ${of}`); }
      else { const of = 1 + random(sent - back); await sendBack(db, id, { kurta: of }); back += of; off += of; log.push(`back ${of}`); }
      if (given >= net && (await db.select({ paid: orders.paidAmountMinor }).from(orders).where(eq(orders.id, id)).get())!.paid === 0) break;
      expect(await owed(db, id), `${id}: ${log.join(" | ")}`).toEqual(all(worth(off) - given));
    }
    expect(given, id).toBe(net);
  }
  expect(unsentFirst).toBeGreaterThan(0);
}

/** 494.99 owed and 494 handed over in cash is all of it; sent by a gateway, the 0.99 stays owed. */
export async function assertCashRestIsSettled(db: Database, open: Open): Promise<void> {
  const byHand = async (id: string) => open(`UPDATE order_payments SET payment_method = 'cod', provider_ref = NULL, provider_secondary_ref = NULL WHERE order_id = '${id}'; UPDATE orders SET payment_method = 'cod' WHERE id = '${id}'`);
  for (const [id, hand] of [["cash_back", true], ["sent_back", false]] as const) {
    await place(open, id, 3, 1_501);
    if (hand) await byHand(id);
    await send(db, id);
    await open(`UPDATE orders SET status = 'delivered' WHERE id = '${id}'`);
    await sendBack(db, id, { kurta: 1 });
    expect(await owed(db, id)).toEqual(all(49_499));
    await refund(db, id, 49_400, 1);
    await later(open, id);
    expect(await owed(db, id), id).toEqual(all(hand ? 0 : 99));
  }
  // It is no less owed with the next item, which cash can pay.
  await sendBack(db, "cash_back", { kurta: 1 });
  expect(await owed(db, "cash_back")).toEqual(all(49_598 + 1));
  // A whole step short is a fee nobody kept, not a rounding.
  await refund(db, "cash_back", 49_400, 1);
  await later(open, "cash_back");
  expect(await owed(db, "cash_back")).toEqual(all(199));
  // Cancelled with its cash given back but for the poisha.
  await place(open, "cancelled_cash", 1, 33);
  await byHand("cancelled_cash");
  await refund(db, "cancelled_cash", 55_900, 0);
  await open("UPDATE orders SET status = 'cancelled' WHERE id = 'cancelled_cash'");
  expect(await owed(db, "cancelled_cash")).toEqual(nothing);
}

/** A gift is no part of what goods are owed: given 12.90, the last item back is still owed its whole price while the store holds it. */
export async function assertGiftIsNoPartOfGoods(db: Database, open: Open): Promise<void> {
  const net = await place(open, "gift", 2, 67_856);
  await send(db, "gift");
  await open("UPDATE orders SET status = 'delivered' WHERE id = 'gift'");
  await processRefund(db, { orderId: "gift", amountMinor: 1_290, reason: "Sorry", requestKey: "gift_gesture", goodwill: true }, undefined, gateway.providers);
  await later(open, "gift");
  await sendBack(db, "gift", { kurta: 1 });
  await refund(db, "gift", net / 2, 1);
  await later(open, "gift");
  await sendBack(db, "gift", { kurta: 1 });
  expect(net / 2).toBe(16_072);
  expect(await owed(db, "gift")).toEqual(all(16_072));
}
