// Test-only: parcels, returns, money given back and the courier's words in
// every order of each other, on SQLite and PostgreSQL. No model of its own
// beside the rows: what is asked after every step is that the ledger, the
// lines, the parcels, the money and what the order offers say one thing.
import { and, eq, sql } from "drizzle-orm";
import { expect } from "vitest";
import { safeBatch, type Database } from "@scalius/database/client";
import { deliveryShipments, inventoryMovements, orderEvents, orderFulfillments, orderPayments, orderReturns, orders, productVariants } from "@scalius/database/schema";
import { AppError, ConflictError } from "@scalius/core/errors";
import { isOrderOver } from "@scalius/shared/order-due";
import { COURIER_SHIPMENT_STATUSES } from "@scalius/shared/shipment-state";
import { applyCourierReport, holdUnfollowed } from "../delivery";
import { deriveGiftCardKeys } from "../gift-cards/crypto";
import { writeOrderRows } from "../order-kernel";
import { buildGiftCardIssueStatements } from "../gift-cards/issue";
import { buildGiftCardRedemptionStatements } from "../gift-cards/ledger";
import { adjustStock, setStock } from "../inventory";
import { approveOrderReturn, cancelOrderReturn, createOrderReturn, getOrderDetails, getOrderReturn, receiveOrderReturn, updateOrderStatus } from "../orders";
import { processCodAction } from "./delivery-outcomes";
import { askedOfParcels, expectAWayOn } from "./parcel-asks.scenario";
import { voidOrderFulfilment } from "./ledger";
import { canBeBack, howParcelEnded, sendParcelAgain, takeParcelBack } from "./parcel-back";
import { readCarried } from "./parcel-units";
import { reconcileOrderShipment, resolveCourierReport } from "./reconcile";
import { FAKE_GATEWAY_ID } from "../payments/gateways/testing";
import { deriveOrderPaymentState, paymentLedgerTotalsSql } from "../payments/payment-state";
import { readClosedOrderQuestion } from "./order-lives-again";
import { bookParcel, cancelBooking, push, readOrder, refund, refundedUnitsOrder, send } from "./refunded-units.scenario";

const PRICE = 50_000;
const STAFF = { type: "admin" as const, id: null };

/** mulberry32: one seed, one walk. */
function randomOf(seed: number) {
  let state = seed * 2_654_435_761 >>> 0;
  return (bound: number) => {
    state = state + 0x6d2b79f5 >>> 0;
    let t = Math.imul(state ^ state >>> 15, state | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return Math.floor(((t ^ t >>> 14) >>> 0) / 4_294_967_296 * bound);
  };
}

/** Units of the order off the shelf and held for it, by the stock's own ledger. */
async function ledgerOf(db: Database, id: string) {
  const row = await db.select({
    off: sql<number>`coalesce(sum(CASE ${inventoryMovements.type} WHEN 'deducted' THEN ${inventoryMovements.quantity} WHEN 'restored' THEN -${inventoryMovements.quantity} ELSE 0 END), 0)`.mapWith(Number),
    held: sql<number>`coalesce(sum(${inventoryMovements.reservedStockDelta}), 0)`.mapWith(Number),
  }).from(inventoryMovements).where(eq(inventoryMovements.orderId, id)).get();
  return row!;
}
/** What the shop's accounts say came in and went out for the order. */
async function wallet(db: Database, id: string): Promise<number> {
  const rows = await db.select({ type: orderPayments.paymentType, status: orderPayments.status, amount: orderPayments.amountMinor }).from(orderPayments).where(eq(orderPayments.orderId, id)).all();
  return rows.reduce((sum, row) => sum + (row.type === "refund" ? row.status === "refunded" ? -row.amount : 0 : row.status === "succeeded" ? row.amount : 0), 0);
}
const units = (order: Awaited<ReturnType<typeof readOrder>>, pick: "sent" | "back" | "left") => Object.values(order.lines).reduce((sum, line) => sum + line[pick], 0);

/** An order that ended has units out only in parcels whose booking was called off before, and each of those is shown to staff as one to press or answer. */
async function expectAskedOfCalledOff(db: Database, id: string, out: number, why: string): Promise<void> {
  const { report, repair, pressable, parcels } = await askedOfParcels(db, id);
  let calledOff = 0;
  for (const parcel of parcels) {
    const carried = (await readCarried(db, id, parcel.id)).lines.reduce((sum, line) => sum + line.carried, 0);
    const voided = await db.select({ id: orderFulfillments.id }).from(orderFulfillments).where(and(eq(orderFulfillments.shipmentId, parcel.id), eq(orderFulfillments.status, "voided"))).limit(1).get();
    if (carried === 0 || !voided) continue;
    calledOff += carried;
    expect(Boolean(report) || repair || pressable.some((one) => one.id === parcel.id), `parcel ${parcel.status} of an order that ended asks nobody: ${why}`).toBe(true);
  }
  expect(calledOff, `out of an order that ended, in no parcel that was called off: ${why}`).toBe(out);
}

/** The order's stored money is what its payment rows and returned goods say. */
async function expectLedgerAgrees(db: Database, id: string, why: string): Promise<void> {
  const row = (await db.select({ total: orders.totalAmountMinor, terms: orders.paymentTermsDays, paid: orders.paidAmountMinor, due: orders.balanceDueMinor, status: orders.paymentStatus, ...paymentLedgerTotalsSql(id) }).from(orders).where(eq(orders.id, id)).get())!;
  const { paidAmountMinor, balanceDueMinor, paymentStatus } = deriveOrderPaymentState({ totalAmountMinor: row.total, deferred: row.terms !== null, ledger: row });
  expect([row.paid, row.due, row.status], `the ledger: ${why}`).toEqual([paidAmountMinor, balanceDueMinor, paymentStatus]);
}

/**
 * A clock for the walk: every look at it is a millisecond later. Parcels and
 * returns of one second then stand in the order they were made (`timeId`), so
 * one seed is one history at every run.
 */
export function walkClock(): () => number {
  let now = Date.now();
  return () => now += 1;
}

/** The shelf as full as at first: a store that many seeds share runs dry after some hundred of them, and a late seed then says nothing of parcels. */
async function fullShelf(db: Database, seed: string): Promise<void> {
  for (const { id, free } of await db.select({ id: productVariants.id, free: sql<number>`${productVariants.stock} - ${productVariants.reservedStock}`.mapWith(Number) }).from(productVariants).where(eq(productVariants.trackInventory, true)).orderBy(productVariants.id).all()) {
    if (free < 1_000) await adjustStock(db, id, 1_000 - free, `full-shelf-${seed}-${id}`, "Found");
  }
}

/** One order through `steps` random moves of the courier, staff and the buyer. Answers its history, what was met goes to `seen`. */
export async function walkOrder(db: Database, id: string, seed: number, steps: number, seen: Set<string>): Promise<string[]> {
  const random = randomOf(seed);
  const pick = <T>(items: readonly T[]): T => items[random(items.length)]!;
  const log: string[] = [];
  /** What a move answers, or its refusal: any other error ends the walk. */
  const tried = async (what: string, act: () => Promise<unknown>): Promise<boolean> => {
    try {
      const answer = await act();
      // An id says nothing of the history.
      log.push(`${what}: ${typeof answer === "string" ? answer.replace(/^shp_\w+$/, "done") : "done"}`);
      seen.add(what.split(",")[0]!);
      return true;
    } catch (error) {
      if (!(error instanceof AppError)) throw new Error(`seed ${seed} ${id}: ${log.join(" | ")} | ${what}: ${(error as Error).stack}`);
      log.push(`${what}: no (${error.message.slice(0, 40)})`);
      return false;
    }
  };
  let money = await wallet(db, id);
  const parcels = () => db.select({ id: deliveryShipments.id, returningAt: deliveryShipments.returningAt, provider: deliveryShipments.providerId, status: deliveryShipments.status })
    .from(deliveryShipments).where(eq(deliveryShipments.orderId, id)).orderBy(deliveryShipments.createdAt, deliveryShipments.id).all();

  for (let step = 0; step < steps; step += 1) {
    const move = random(23);
    const each = await parcels();
    const now = await readOrder(db, id);
    if (move < 7) {
      const parcel = pick(each.filter((one) => one.provider !== null));
      const word = pick(COURIER_SHIPMENT_STATUSES);
      if (parcel) {
        // Staff had it in their hands: whatever its courier says of it later is kept or asked, and takes nothing off the shelf.
        const inHand = await howParcelEnded(db, id, parcel.id), before = (await ledgerOf(db, id)).off;
        await tried(`courier, ${word}`, () => push(db, parcel.id, word));
        if (inHand) expect((await ledgerOf(db, id)).off, `seed ${seed} ${id}: ${log.join(" | ")}: a parcel staff had ("${inHand.as}") left the shelf by a word`).toBe(before);
      }
    } else if (move < 10) {
      const { report, parcels: held } = await askedOfParcels(db, id);
      const waiting = held.find((one) => one.status === "reconcile_required");
      if (report && waiting) {
        const decision = pick(["apply", "back", "keep"] as const);
        const closed = isOrderOver((await getOrderDetails(db, id))!);
        const named = (await readClosedOrderQuestion(db, id, waiting.id, report.reportedStatus))?.totalAmount;
        if (await tried(`${decision}${closed ? " of an order that was over" : ""}, ${report.reportedStatus}`, () => resolveCourierReport(db, id, waiting.id, decision, { status: report.reportedStatus, rawStatus: report.rawStatus }))
          && closed && decision === "apply" && (await readOrder(db, id)).status === "delivered") {
          seen.add("lives again");
          const lived = (await getOrderDetails(db, id))!;
          // Staff speak to the buyer from the number in the question: it is what the order asks for.
          expect(lived.balanceDue, `named ${named} ${id} ${log.join(" | ")}`).toBe(named);
          await expectLedgerAgrees(db, id, `${id} ${log.join(" | ")}`);
          const back = units(await readOrder(db, id), "back");
          expect(lived.balanceDue * 100, `${id} ${log.join(" | ")}`).toBe(Math.max(0, lived.totalAmount * 100 - back * PRICE));
        }
      }
    } else if (move < 13) {
      const parcel = pick(each);
      if (parcel) {
        const { lines } = await readCarried(db, id, parcel.id);
        const partial = parcel.status === "partial_delivered";
        await tried(partial ? "counted" : "it is here", () => takeParcelBack(db, {
          orderId: id, shipmentId: parcel.id, actorId: null,
          ...(partial ? { countedFor: "kept_in_part" as const, lines: lines.map((line) => { const quantity = random(line.carried + 1); return { orderItemId: line.orderItemId, quantity, good: quantity }; }) } : {}),
        }).then(({ outcome }) => outcome));
      }
    } else if (move === 13) {
      const parcel = pick(each);
      if (now.status === "confirmed" && units(now, "left") > 0) await tried("booked", () => bookParcel(db, id));
      else if (parcel && await tried("send it again", () => sendParcelAgain(db, { orderId: id, shipmentId: parcel.id, actorId: null }).then(({ outcome }) => outcome))) {
        const waits = await readOrder(db, id);
        if (waits.status === "confirmed" && units(waits, "left") > 0) await tried("booked again", () => bookParcel(db, id));
      }
    } else if (move < 18) {
      const open = await db.select({ id: orderReturns.id, status: orderReturns.status }).from(orderReturns)
        .where(and(eq(orderReturns.orderId, id), sql`${orderReturns.status} IN ('requested', 'approved', 'receiving')`)).orderBy(orderReturns.id).all();
      const one = pick(open);
      if (!one || random(3) === 0) {
        const line = pick(Object.keys(now.lines));
        await tried("a return is asked for", () => createOrderReturn(db, id, { commandKey: `ask-${seed}-${step}-${id}`, expectedOrderVersion: now.version, reason: "Size", lines: [{ orderItemId: `${id}_${line}`, quantity: 1 + random(now.lines[line]!.quantity) }] }, STAFF));
      } else {
        const asked = await getOrderReturn(db, id, one.id);
        const keys = { expectedVersion: asked.version };
        if (one.status === "requested") {
          const yes = random(4) > 0;
          await tried(yes ? "a return is accepted" : "a return is refused", () => approveOrderReturn(db, id, one.id, { ...keys, commandKey: `yes-${seed}-${step}-${id}`, lines: asked.lines.map((line) => ({ lineId: line.id, approvedQuantity: yes ? line.requestedQuantity : 0, rejectedQuantity: yes ? 0 : line.requestedQuantity })) }, STAFF));
        } else if (random(4) === 0) {
          await tried("a return is called off", () => cancelOrderReturn(db, id, one.id, { ...keys, commandKey: `off-${seed}-${step}-${id}`, reason: "Kept" } as never, STAFF));
        } else {
          const lines = asked.lines.flatMap((line) => { const quantity = random(line.approvedQuantity - line.receivedQuantity + 1); return quantity > 0 ? [{ lineId: line.id, receivedQuantity: quantity, restockQuantity: quantity, damagedQuantity: 0 }] : []; });
          if (lines.length > 0) await tried("a return is received", () => receiveOrderReturn(db, id, one.id, { ...keys, commandKey: `in-${seed}-${step}-${id}`, lines }, STAFF));
        }
      }
    } else if (move === 18) {
      const details = (await getOrderDetails(db, id))!;
      if (details.paymentMethod === "cod") {
        if (await tried("cash", () => processCodAction(db, id, { action: "collected", collectedBy: "Rider", collectedAmountMinor: Math.round(details.balanceDue * 100) }))) money += Math.round(details.balanceDue * 100);
      } else if (details.paidAmount > 0) {
        const amountMinor = Math.round(details.paidAmount * 100);
        const all = random(2) === 0 ? {} : Object.fromEntries(Object.entries(now.lines).map(([line, { quantity, refunded }]) => [line, quantity - refunded]));
        if (await tried("all the money goes back", () => refund(db, id, all, { amountMinor }))) money -= amountMinor;
      }
    } else if (move >= 20) {
      const [own] = await ownHandOvers(db, id);
      if (own) await tried("the own parcel is taken back", () => voidOrderFulfilment(db, id, own).then(({ replayed }) => replayed ? "already" : "taken"));
    } else {
      const parcel = pick(each.filter((one) => one.provider !== null));
      if (parcel && random(2) === 0) await tried("our cancel of the booking", () => cancelBooking(db, id, parcel.id).then(({ outcome }) => outcome));
      else if (await tried("the order is cancelled", () => updateOrderStatus(db, id, "cancelled")) && await paidByCard(db, id)) money = 0;
    }

    const after = await readOrder(db, id);
    const { off, held } = await ledgerOf(db, id);
    const [sent, back, left] = [units(after, "sent"), units(after, "back"), units(after, "left")];
    const why = `seed ${seed} ${id}: ${log.join(" | ")} -> ${JSON.stringify({ status: after.status, lines: after.lines, off, held })}`;
    expect(off, `the shelf: ${why}`).toBe(sent - back);
    const over = isOrderOver((await getOrderDetails(db, id))!);
    if (["confirmed", "shipped"].includes(after.status) && !over) expect(held, `held for it: ${why}`).toBe(left);
    if (over) expect(held, `held for an order that is over: ${why}`).toBe(0);
    // Back is received: an order is returned exactly when every unit that left was, and none is left to send.
    // (Of one whose money went back in one sum, no item named, what never left is nobody's any more.)
    // Or a rider has a parcel after all whose booking was called off: that reopens nothing, and the parcel asks.
    if (after.status === "returned") expect(over && held === 0 ? 0 : left, why).toBe(0);
    if (["returned", "cancelled"].includes(after.status) && sent > back) await expectAskedOfCalledOff(db, id, sent - back, why);
    // Nobody pays or sends one that has nothing out and all its money back: it is not open.
    if (sent === back && over) expect(["confirmed", "shipped"], `open for ever: ${why}`).not.toContain(after.status);
    // One that sent nothing and whose units were all refunded, its delivery kept, is staff's to cancel.
    if (["confirmed", "shipped"].includes(after.status)) expect(sent === 0 || left > 0 || sent > back, `nothing of it is anywhere: ${why}`).toBe(true);
    for (const parcel of await parcels()) {
      if (parcel.returningAt === null) continue;
      const { lines } = await readCarried(db, id, parcel.id);
      expect(lines.length === 0 || lines.some((line) => line.carried > 0), `a parcel with no unit out is shown as coming back: ${why}`).toBe(true);
      if (lines.length === 0) expect(canBeBack(parcel), why).toBe(true);
    }
    expect(await wallet(db, id), `the accounts: ${why}`).toBe(money);
    const told = await db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(orderEvents).where(and(eq(orderEvents.orderId, id), sql`${orderEvents.data} LIKE '%"buyerHasIt":true%'`)).get();
    if (told!.n > 1) seen.add("lives again twice");
    await expectAWayOn(db, id, why);
  }
  const status = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, id)).get();
  seen.add(`ends ${status!.status}`);
  return [...log, status!.status];
}

/** Everything a long enough run must have met. */
export const WALK_MEETS = ["courier", "it is here", "counted", "send it again", "booked", "booked again", "a return is asked for", "a return is accepted", "a return is refused", "a return is received", "a return is called off",
  "all the money goes back", "cash", "our cancel of the booking", "the own parcel is taken back", "the order is cancelled", "lives again", "back of an order that was over"] as const;

/** An order of the walk's own: some kurtas and mugs, paid before or in cash, some sent with the shop's rider, the rest booked. */
export async function openWalkOrder(db: Database, open: (sql: string) => unknown, id: string, seed: number): Promise<void> {
  const random = randomOf(seed + 7_919);
  const [kurta, mug] = [1 + random(3), random(3)];
  await fullShelf(db, id);
  await open(refundedUnitsOrder(id, { kurta, ...(mug ? { mug } : {}) }));
  if (random(2) === 0) await open(paidInCash(id));
  // A fifth are over at once: all the money back and the booking called off, whichever came first.
  const over = seed % 5 === 4;
  if (over) await paidWith(db, open, id, PAID_WITH[random(PAID_WITH.length)]!);
  if (kurta > 1 && random(3) === 0) await send(db, id, { kurta: 1 });
  // Some have a part with the shop's own rider and nothing booked, the money back or not.
  if (kurta > 1 && seed % 5 === 3) {
    if ((await askedOfParcels(db, id)).parcels.length === 0) await send(db, id, { kurta: 1 });
    if (random(2) === 0 && (await readOrder(db, id)).heldMinor > 0) await EITHER_WAY["all the money goes back, no item named"]!(db, id);
    return;
  }
  await bookParcel(db, id);
  if (over) {
    const clicks = [EITHER_WAY["all the money goes back"]!, EITHER_WAY["our cancel of the booking"]!];
    for (const click of random(2) === 0 ? clicks : clicks.reverse()) await click(db, id);
    return;
  }
  // A third of the bookings are called off at once: the order can be cancelled, and its courier may have the parcel all the same.
  if (random(3) === 0) {
    const booked = (await db.select({ id: deliveryShipments.id }).from(deliveryShipments).where(and(eq(deliveryShipments.orderId, id), sql`${deliveryShipments.providerId} IS NOT NULL`)).get())!;
    await cancelBooking(db, id, booked.id);
    if (random(2) === 0) await updateOrderStatus(db, id, "cancelled").catch((error: unknown) => { if (!(error instanceof AppError)) throw error; });
  }
}

/** Turns an order of `refundedUnitsOrder` into one paid at the door. */
const paidInCash = (id: string): string => `UPDATE orders SET payment_method = 'cod', payment_status = 'unpaid', balance_due_minor = total_amount_minor, paid_amount_minor = 0 WHERE id = '${id}';
  DELETE FROM order_payments WHERE order_id = '${id}'; INSERT INTO cod_tracking (id, order_id, cod_status) VALUES ('cod_${id}', '${id}', 'pending');`;

const PAID_WITH = ["online", "by hand", "gift card"] as const;
/** The order of `refundedUnitsOrder`, paid whole before it was sent, by another way than the page. */
async function paidWith(db: Database, open: (sql: string) => unknown, id: string, way: typeof PAID_WITH[number]): Promise<void> {
  await open(`UPDATE orders SET payment_method = '${FAKE_GATEWAY_ID}', payment_status = 'paid', paid_amount_minor = total_amount_minor, balance_due_minor = 0 WHERE id = '${id}'; DELETE FROM cod_tracking WHERE order_id = '${id}'`);
  const { total } = (await db.select({ total: orders.totalAmountMinor }).from(orders).where(eq(orders.id, id)).get())!;
  await open(`DELETE FROM order_payments WHERE order_id = '${id}'`);
  if (way === "gift card") {
    const card = `gc_walk_card_${id}`;
    await safeBatch(db, (await buildGiftCardIssueStatements(db, await deriveGiftCardKeys("parcel-walk-test-credential-key-0123456789"), {
      id: card, source: "manual", amountMinor: total, currencyCode: "BDT", expiresAt: null, customerId: null, recipient: null, message: null, note: null,
      issuedByUserId: null, idempotencyKey: `issue:${id}`, actor: { type: "admin", id: null },
    })).statements as never);
    await writeOrderRows(db, id, buildGiftCardRedemptionStatements(db, { orderId: id, currencyCode: "BDT", redemptions: [{ giftCardId: card, appliedMinor: total }] }));
    await open(`UPDATE orders SET payment_method = 'gift_card' WHERE id = '${id}'`);
    return;
  }
  const method = way === "online" ? FAKE_GATEWAY_ID : "manual";
  await open(`UPDATE orders SET payment_method = '${method}' WHERE id = '${id}';
    INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status, provider_ref, provider_secondary_ref)
    VALUES ('${id}_paid', '${id}', ${total}, 'BDT', '${method}', 'full', 'succeeded', ${way === "online" ? `'gw_${id}', 'txn_${id}'` : "NULL, NULL"})`);
}
async function paidByCard(db: Database, id: string): Promise<boolean> {
  return (await db.select({ method: orders.paymentMethod }).from(orders).where(eq(orders.id, id)).get())?.method === "gift_card";
}

type Click = (db: Database, id: string) => Promise<unknown>;
const parcelOf = async (db: Database, id: string, booked: boolean) => (await db.select({ id: deliveryShipments.id }).from(deliveryShipments)
  .where(and(eq(deliveryShipments.orderId, id), booked ? sql`${deliveryShipments.providerId} IS NOT NULL` : sql`${deliveryShipments.providerId} IS NULL`)).orderBy(deliveryShipments.createdAt, deliveryShipments.id).get())?.id ?? "none";
/** The hand-overs to the shop's own rider that stand, oldest first. */
const ownHandOvers = async (db: Database, id: string) => (await db.select({ id: orderFulfillments.id }).from(orderFulfillments).innerJoin(deliveryShipments, eq(deliveryShipments.id, orderFulfillments.shipmentId))
  .where(and(eq(orderFulfillments.orderId, id), eq(orderFulfillments.status, "active"), sql`${deliveryShipments.providerId} IS NULL`)).orderBy(orderFulfillments.createdAt, orderFulfillments.id).all()).map((row) => row.id);
/**
 * Presses that may come in either order: what each does does not wait for the
 * other. That another parcel is delivered is none of them: the order is
 * delivered with it, and no parcel called off afterwards opens it again.
 */
const EITHER_WAY: Record<string, Click> = {
  "all the money goes back": async (db, id) => {
    const { lines, heldMinor } = await readOrder(db, id);
    await refund(db, id, Object.fromEntries(Object.entries(lines).map(([line, { quantity, refunded }]) => [line, quantity - refunded])), { amountMinor: heldMinor });
  },
  "all the money goes back, no item named": async (db, id) => refund(db, id, {}, { amountMinor: (await readOrder(db, id)).heldMinor }),
  "the goods' money goes back, the delivery kept": async (db, id) => refund(db, id, Object.fromEntries(Object.entries((await readOrder(db, id)).lines).map(([line, { quantity, refunded }]) => [line, quantity - refunded]))),
  "one unit is refunded": (db, id) => refund(db, id, { kurta: 1 }),
  "our cancel of the booking": async (db, id) => cancelBooking(db, id, await parcelOf(db, id, true)),
  "the courier's cancel": async (db, id) => push(db, await parcelOf(db, id, true), "cancelled"),
  "the booking is sent again": async (db, id) => sendParcelAgain(db, { orderId: id, shipmentId: await parcelOf(db, id, true), actorId: null }),
  "the booking is here": async (db, id) => takeParcelBack(db, { orderId: id, shipmentId: await parcelOf(db, id, true), actorId: null }),
  "the own parcel is here": async (db, id) => takeParcelBack(db, { orderId: id, shipmentId: await parcelOf(db, id, false), actorId: null }),
  "the own parcel is taken back": async (db, id) => voidOrderFulfilment(db, id, (await ownHandOvers(db, id))[0] ?? "none").then(() => undefined),
  "the order is cancelled": (db, id) => updateOrderStatus(db, id, "cancelled"),
};

/** Everything the shop reads of an order, without its ids. */
async function wholeOf(db: Database, id: string) {
  const [details, { lines, badge }, { off, held }, asked, accounts] = [(await getOrderDetails(db, id))!, await readOrder(db, id), await ledgerOf(db, id), await askedOfParcels(db, id), await wallet(db, id)];
  return {
    // Both the goods and the money are back: the later of the two names the order, and nothing else tells the names apart.
    status: details.status === "returned" && details.paymentStatus === "refunded" ? "refunded" : details.status, payment: details.paymentStatus, total: details.totalAmount, due: details.balanceDue, paid: details.paidAmount, toReturn: details.refundDue, badge, off,
    // How many units a refund was for says when it was made; what it settled is in the sums.
    lines: Object.fromEntries(Object.entries(lines).map(([line, { refunded: _refunded, ...units }]) => [line, units])), held, accounts,
    parcels: asked.parcels.map(({ status, returningAt }) => `${status}${returningAt === null ? "" : " (asked)"}`), report: asked.report?.reportedStatus ?? null, pressable: asked.pressable.length,
  };
}

/**
 * The same presses in another order end the same, where neither forbids the
 * other: two orders alike, two presses drawn, one way round on each; then the
 * courier's words and staff's answer, the same on both.
 */
export async function assertEitherWay(db: Database, open: (sql: string) => unknown, seed: number, seen: Set<string>): Promise<void> {
  const random = randomOf(seed + 104_729);
  const [kurta, mug, own, way] = [1 + random(3), random(2), random(2) === 0, PAID_WITH[random(PAID_WITH.length)]!];
  // Of some the shop's own parcel is back before the two presses: that says nothing of the booked one. Half of those then end the order.
  const ownBack = own && kurta > 1 && random(2) === 0, ends = ownBack && random(2) === 0;
  const names = Object.keys(EITHER_WAY);
  const first = (ends ? ["all the money goes back", "all the money goes back, no item named", "the goods' money goes back, the delivery kept"] : names)[random(ends ? 3 : names.length)]!;
  const second = ends ? ["our cancel of the booking", "the courier's cancel"][random(2)]! : names.filter((name) => name !== first)[random(names.length - 1)]!;
  const words = [["delivered"], ["picked_up", "delivered"], ["returning", "delivered"], ["in_transit", "partial_delivered"], ["returning"]][random(5)] as Parameters<typeof push>[2][];
  const answer = (["apply", "back", "keep"] as const)[random(3)]!;
  const ids = [`e${seed}a`, `e${seed}b`] as const;
  const log = `seed ${seed}: ${kurta} kurta, ${mug} mug, ${own && kurta > 1 ? `one sent before${ownBack ? " and back" : ""}, ` : ""}paid ${way}; ${first} / ${second}`;
  const no = new Array<string>();
  await fullShelf(db, ids[0]);
  for (const [index, id] of ids.entries()) {
    await open(refundedUnitsOrder(id, { kurta, ...(mug ? { mug } : {}) }));
    await paidWith(db, open, id, way);
    if (own && kurta > 1) await send(db, id, { kurta: 1 });
    if (ownBack) await EITHER_WAY["the own parcel is here"]!(db, id);
    await bookParcel(db, id);
    for (const name of index === 0 ? [first, second] : [second, first]) {
      try {
        const answer = await EITHER_WAY[name]!(db, id);
        // The other end came first and this press changed nothing: the two are one decision.
        const outcome = typeof answer === "string" ? answer : (answer as { outcome?: string } | undefined)?.outcome;
        if (outcome && !["applied", "taken", "cancelled"].includes(outcome)) no.push(name);
      } catch (error) {
        if (!(error instanceof AppError)) throw new Error(`${log}, ${id}, ${name}: ${(error as Error).stack}`);
        no.push(`${index === 0 ? "" : "the other way round, "}${name}`);
      }
    }
  }
  if (no.length > 0) return void seen.add("one forbids the other");
  const same = async (what: string) => {
    const [one, other] = [await wholeOf(db, ids[0]), await wholeOf(db, ids[1])];
    expect(one, `${log}, ${what}`).toEqual(other);
    for (const id of ids) await expectAWayOn(db, id, `${log}, ${what}, ${id}`);
    return one;
  };
  await same("pressed");
  seen.add([first, second].sort().join(" / "));
  const said: string[] = [];
  for (const word of words) {
    for (const id of ids) await push(db, await parcelOf(db, id, true), word);
    said.push(word);
    const { report } = await same(`then ${said.join(", ")}`);
    if (!report) continue;
    const named = await Promise.all(ids.map(async (id) => (await readClosedOrderQuestion(db, id, await parcelOf(db, id, true), word))?.totalAmount));
    const answers = await Promise.all(ids.map(async (id) => resolveCourierReport(db, id, await parcelOf(db, id, true), answer, { status: word, rawStatus: word }).then(() => "done", (error: unknown) => { if (!(error instanceof AppError)) throw error; return error.message; })));
    expect(answers[0], `${log}, ${said.join(", ")}, ${answer}`).toBe(answers[1]);
    // Nobody took the booked parcel in: whatever became of the rest of the order, its buyer can have it.
    if (answer === "apply" && ![first, second].some((name) => name.startsWith("the booking is"))) expect(answers[0], `${log}, ${said.join(", ")}: he has it`).toBe("done");
    if (answer === "apply" && ownBack) seen.add("lives again beside one that is back");
    for (const [index, id] of ids.entries()) if (answer === "apply" && answers[index] === "done" && named[index] !== undefined) {
      expect((await getOrderDetails(db, id))!.balanceDue, `${log}, ${said.join(", ")}: the question named it`).toBe(named[index]);
      await expectLedgerAgrees(db, id, `${log}, ${said.join(", ")}`);
    }
    said.push(answer);
    if ((await same(`then ${said.join(", ")}`)).status === "delivered" && answer === "apply") seen.add("lives again either way");
  }
}

/**
 * However orders end and whenever the shelf is counted, a parcel's units leave
 * it once: some bookings called off, a count that finds some of those units
 * gone, each order cancelled, refunded or left open before it or after, and
 * then every courier turns out to have its parcel.
 */
export async function assertCountOnce(db: Database, open: (sql: string) => unknown, seed: number, seen: Set<string>): Promise<void> {
  const random = randomOf(seed + 15_485_863);
  const shelf = async () => (await db.select({ stock: productVariants.stock }).from(productVariants).where(eq(productVariants.id, "v_kurta")).get())!.stock;
  await fullShelf(db, `count-${seed}`);
  const before = await shelf(), log: string[] = [], parcels: Array<{ id: string; booked: string; units: number; end: string }> = [];
  for (let n = 0; n < 1 + random(3); n += 1) {
    const id = `c${seed}_${n}`, units = 1 + random(3), end = (["cancelled", "all money back", "goods' money back", "left open"] as const)[random(4)]!;
    await open(refundedUnitsOrder(id, { kurta: units }));
    if (end === "cancelled") await open(paidInCash(id));
    const booked = await bookParcel(db, id);
    await cancelBooking(db, id, booked);
    parcels.push({ id, booked, units, end });
  }
  const ends = async (one: typeof parcels[number]) => {
    log.push(`${one.id} ${one.end}`);
    if (one.end === "cancelled") await updateOrderStatus(db, one.id, "cancelled");
    else if (one.end !== "left open") await refund(db, one.id, { kurta: one.units }, one.end === "all money back" ? { amountMinor: one.units * PRICE + 6_000 } : {});
  };
  const all = parcels.reduce((sum, one) => sum + one.units, 0), gone = random(all + 1), early = parcels.filter(() => random(2) === 0);
  for (const one of early) await ends(one);
  if (gone > 0) await setStock(db, "v_kurta", before - gone, `stocktake-count-${seed}-0123456789`);
  log.push(`counted, ${gone} of ${all} gone`);
  for (const one of parcels) if (!early.includes(one)) await ends(one);
  for (const { id, booked } of parcels.sort(() => random(3) - 1)) {
    const words = ([["in_transit", "delivered"], ["delivered"], ["returning", "delivered"]] as const)[random(3)]!;
    for (const word of words) if (await push(db, booked, word) === "held") await resolveCourierReport(db, id, booked, "apply", { status: word, rawStatus: word });
    log.push(`${id} ${words.join(", ")}`);
  }
  expect(await shelf() - before, `seed ${seed}: ${log.join(" | ")}`).toBe(-all);
  if (gone > 0 && early.length < parcels.length) seen.add("counted before the end");
}

/** "Delivered" is never lost: held while the order was busy, then lesser words, then the money or none of it back, then Repair. */
export async function assertDeliveredOutlives(db: Database, open: (sql: string) => unknown, seed: number): Promise<void> {
  const random = randomOf(seed + 32_452_843), id = `d${seed}`;
  await fullShelf(db, id);
  await open(refundedUnitsOrder(id, { kurta: 2 }));
  const booked = await bookParcel(db, id);
  await push(db, booked, "in_transit");
  const held = random(2) === 0 ? "delivered" : "in_transit";
  if (held === "delivered") await applyCourierReport(db, booked, { status: "delivered", rawStatus: "delivered" });
  await holdUnfollowed(db, booked, held, new ConflictError("The order was busy."));
  if (held !== "delivered") await push(db, booked, "delivered");
  const back = random(3), log = [`held at ${held}`];
  for (let n = random(4); n > 0; n -= 1) { const word = (["pending", "picked_up", "in_transit", "out_for_delivery", "on_hold", "unknown"] as const)[random(6)]!; await push(db, booked, word, `late ${word}`); log.push(word); }
  if (back > 0) await refund(db, id, { kurta: 2 }, back === 1 ? {} : { amountMinor: 2 * PRICE + 6_000 });
  log.push(["no money back", "the goods' money back", "all the money back"][back]!);
  await reconcileOrderShipment(db, id, booked);
  const { report, parcels: [parcel] } = await askedOfParcels(db, id);
  expect(back > 0 ? report?.reportedStatus : parcel!.status, `seed ${seed}: ${log.join(" | ")}`).toBe("delivered");
}

/** A booking called off or given up for lost while the order was busy, then the rider has the parcel, then vague words, then Repair: that he has it stands, and its units are out. */
export async function assertRiderOutlives(db: Database, open: (sql: string) => unknown, seed: number): Promise<void> {
  const random = randomOf(seed + 49_979_687), id = `h${seed}`;
  await fullShelf(db, id);
  await open(refundedUnitsOrder(id, { kurta: 1 + random(3) }));
  const booked = await bookParcel(db, id), held = (["cancelled", "failed", "pending"] as const)[random(3)]!;
  if (held !== "pending") await applyCourierReport(db, booked, { status: held, rawStatus: held });
  await holdUnfollowed(db, booked, held, new ConflictError("The order was busy."));
  if (held === "pending" && random(2) === 0) await push(db, booked, "cancelled");
  const has = (["picked_up", "in_transit", "out_for_delivery"] as const)[random(3)]!, log = [held, has];
  await push(db, booked, has);
  for (let n = random(3); n > 0; n -= 1) { const word = (["pending", "on_hold", "unknown"] as const)[random(3)]!; await push(db, booked, word, `late ${word}`); log.push(word as never); }
  await reconcileOrderShipment(db, id, booked);
  const order = await readOrder(db, id), why = `seed ${seed}: ${log.join(" | ")}`;
  // The last word is where it is, as of a parcel that never waited; that a rider has it stands beside that.
  expect((await db.select({ since: deliveryShipments.pickedUpAt }).from(deliveryShipments).where(eq(deliveryShipments.id, booked)).get())!.since, why).not.toBeNull();
  expect([order.status, units(order, "left"), (await ledgerOf(db, id)).off], why).toEqual(["shipped", 0, units(order, "sent")]);
}

/**
 * A parcel that waits for staff is no other parcel: two orders alike hear the
 * same words, one of them waits from a random word on, and after its Repair
 * both stand the same.
 */
export async function assertWaitingChangesNothing(db: Database, open: (sql: string) => unknown, seed: number, seen: Set<string>): Promise<void> {
  const random = randomOf(seed + 86_028_121), kurta = 1 + random(3), start = random(6), cod = random(2) === 0;
  const words = Array.from({ length: 1 + random(5) }, () => COURIER_SHIPMENT_STATUSES[random(COURIER_SHIPMENT_STATUSES.length)]!), from = random(words.length);
  const ids = [`w${seed}a`, `w${seed}b`] as const;
  const log = `seed ${seed}: ${kurta} kurta, start ${start}${cod ? ", in cash" : ""}: ${words.map((word, at) => at === from ? `[waits] ${word}` : word).join(" | ")}`;
  await fullShelf(db, ids[0]);
  let waited = false;
  for (const [index, id] of ids.entries()) {
    await open(refundedUnitsOrder(id, { kurta }));
    if (cod) await open(paidInCash(id));
    if (start === 1 && kurta > 1) await send(db, id, { kurta: 1 });
    const parcel = await bookParcel(db, id);
    if (start === 2 || start === 3) await cancelBooking(db, id, parcel);
    // One paid before is given back first, which cancels it.
    if (start === 3) await (cod ? updateOrderStatus(db, id, "cancelled") : refund(db, id, {}, { amountMinor: kurta * PRICE + 6_000 }));
    if (start >= 4 && !cod) await refund(db, id, { kurta: start === 4 ? 1 : kurta });
    for (const [at, word] of words.entries()) {
      if (index === 0 || at !== from) { await push(db, parcel, word, `${word} ${at}`); continue; }
      const applied = await applyCourierReport(db, parcel, { status: word, rawStatus: `${word} ${at}` });
      if (applied.outcome !== "applied") continue;
      waited = true;
      await holdUnfollowed(db, parcel, applied.status, new ConflictError("The order was busy."));
    }
    const { repair } = await askedOfParcels(db, id);
    if (repair) await reconcileOrderShipment(db, id, parcel).catch((error: unknown) => { throw new Error(`${log}, Repair: ${String(error)}`); });
    await expectAWayOn(db, id, `${log}, ${id}`);
  }
  const facts = async (id: string) => ({ ...await wholeOf(db, id), where: (await db.select({ status: deliveryShipments.status, pickedUp: sql<number>`${deliveryShipments.pickedUpAt} IS NOT NULL`.mapWith(Boolean) })
    .from(deliveryShipments).where(eq(deliveryShipments.orderId, id)).orderBy(deliveryShipments.createdAt, deliveryShipments.id).all()) });
  const [runs, waits] = [await facts(ids[0]), await facts(ids[1])];
  const differ = Object.keys(runs).filter((key) => JSON.stringify(runs[key as keyof typeof runs]) !== JSON.stringify(waits[key as keyof typeof waits]));
  if (differ.length > 0) throw new Error(`${log}: ${differ.map((key) => `${key} ${JSON.stringify(waits[key as keyof typeof waits])}, without the wait ${JSON.stringify(runs[key as keyof typeof runs])}`).join("; ")}`);
  if (waited) seen.add(`${words.slice(from).length > 1 ? "words while it waits" : "waits at the last word"}`);
}

/** Staff are asked who has a parcel exactly when the units still paid for are with the buyer already: some parcels, some units refunded, delivered or back in any order. */
export async function assertAskedWhenUnpaid(db: Database, open: (sql: string) => unknown, seed: number, seen: Set<string>): Promise<void> {
  const random = randomOf(seed + 67_867_967), id = `u${seed}`, sizes = Array.from({ length: 2 + random(2) }, () => 1 + random(2));
  const all = sizes.reduce((sum, size) => sum + size, 0), refunded = random(all + 1);
  await fullShelf(db, id);
  await open(refundedUnitsOrder(id, { kurta: all }));
  const own: Array<{ id: string; size: number }> = [];
  for (const size of sizes) {
    const before = new Set(own.map((one) => one.id));
    await send(db, id, { kurta: size });
    own.push({ size, id: (await askedOfParcels(db, id)).parcels.find((one) => !before.has(one.id))!.id });
  }
  if (refunded > 0) await refund(db, id, { kurta: refunded });
  let paid = all - refunded, withBuyer = 0;
  const log = [`parcels of ${sizes.join(", ")}`, `${refunded} refunded`];
  for (const one of own.sort(() => random(3) - 1)) {
    if (random(4) === 0) { await takeParcelBack(db, { orderId: id, shipmentId: one.id, actorId: null }); log.push(`${one.size} here`); continue; }
    const asked = refunded > 0 && paid <= withBuyer;
    log.push(`${one.size} delivered`);
    expect(await push(db, one.id, "delivered"), `seed ${seed}: ${log.join(" | ")}`).toBe(asked ? "held" : "applied");
    if (asked) { await resolveCourierReport(db, id, one.id, "apply", { status: "delivered", rawStatus: "delivered" }); paid = all; seen.add("asked"); } else if (refunded > 0) seen.add("not asked");
    withBuyer += one.size;
  }
}

/** Both ends of the press, and the press beside whatever else moves the order at that moment. */
export async function assertPressRaces(db: Database, open: (sql: string) => unknown, rounds: number): Promise<Set<string>> {
  const seen = new Set<string>();
  const here = (id: string, shipmentId: string) => takeParcelBack(db, { orderId: id, shipmentId, actorId: null });
  const again = (id: string, shipmentId: string) => sendParcelAgain(db, { orderId: id, shipmentId, actorId: null });
  type Act = (id: string, booked: string, own: string) => Promise<unknown>;
  const races: Record<string, [Act, Act]> = {
    "here twice": [here, here], "here and again": [here, again], "again and here": [again, here], "again twice": [again, again],
    "two parcels": [(id, _booked, own) => here(id, own), here], "two parcels again": [(id, _booked, own) => again(id, own), again],
    "here and delivered": [here, (_id, booked) => push(db, booked, "delivered")], "again and delivered": [again, (_id, booked) => push(db, booked, "delivered")],
    "here and returned": [here, (_id, booked) => push(db, booked, "returned")], "here and refund": [here, (id) => refund(db, id, { kurta: 1 })],
    "again and refund": [again, (id) => refund(db, id, { kurta: 1 })], "here and cancel": [here, (id) => updateOrderStatus(db, id, "cancelled")],
  };
  for (const [name, acts] of Object.entries(races)) for (let round = 0; round < rounds; round += 1) {
    const id = `race_${name.replaceAll(" ", "_")}_${round}`;
    await fullShelf(db, id);
    await open(refundedUnitsOrder(id, { kurta: 3 }));
    await send(db, id, { kurta: 1 });
    const own = (await db.select({ id: deliveryShipments.id }).from(deliveryShipments).where(eq(deliveryShipments.orderId, id)).get())!.id;
    const booked = await bookParcel(db, id);
    await push(db, booked, "returning");
    const results = await Promise.allSettled(acts.map((act) => act(id, booked, own)));
    const why = `${name} ${round}: ${results.map((result) => result.status === "fulfilled" ? JSON.stringify((result.value as { outcome?: string } | null)?.outcome ?? result.value) : String(result.reason)).join(" | ")}`;
    for (const result of results) if (result.status === "rejected") expect(result.reason, why).toBeInstanceOf(AppError);
    const presses = results.flatMap((result, index) => result.status === "fulfilled" && [here, again].includes(acts[index] as typeof here) ? [result.value as Awaited<ReturnType<typeof here>>] : []);
    if (acts.every((act) => [here, again].includes(act as typeof here)) && presses.length === 2) {
      // One end wins, and the other press reads which.
      expect(presses.map(({ outcome }) => outcome).sort(), why).toEqual(["already", "taken"]);
      const won = presses.findIndex(({ outcome }) => outcome === "taken");
      expect(presses[1 - won]!.ended?.as, why).toBe(acts[won] === here ? "returned" : "sent_again");
      seen.add(`${name}: ${won === 0 ? "first" : "second"}`);
    }
    const order = await readOrder(db, id);
    expect((await ledgerOf(db, id)).off, why).toBe(units(order, "sent") - units(order, "back"));
    if (order.status === "returned") expect(units(order, "sent") - units(order, "back"), why).toBe(0);
    await expectAWayOn(db, id, why);
  }
  return seen;
}
