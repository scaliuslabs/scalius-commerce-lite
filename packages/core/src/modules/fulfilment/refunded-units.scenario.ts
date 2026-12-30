// Test-only: no unit whose money went back ever leaves the store, on SQLite
// (refunded-units.d1.test.ts) and PostgreSQL (refunded-units.postgres-native.test.ts).
// The orders are sent, booked, refunded, taken back, returned and cancelled by
// the services the dashboard, bulk actions and apps call.
import { and, eq } from "drizzle-orm";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { deliveryShipments, orderFulfillments, orderItems, orderRefundLines, orderRefunds, orderReturnLines, orderReturns, orders, productVariants } from "@scalius/database/schema";
import { AppError } from "@scalius/core/errors";
import { ProviderError, type CourierShipmentStatus } from "@scalius/shared/plugins/providers";
import { applyCourierReport, readParcel, type Courier } from "../delivery";
import { createCourierProviders } from "../delivery/couriers/registry";
import { getDeliveryProviderReadinessSummary } from "../delivery/provider-readiness";
import { seedOrderReservationSql } from "../inventory/testing";
import { unitsLeftSql } from "../order-kernel";
import { approveOrderReturn, createOrderReturn, getOrderDetails, getOrderReturn, receiveOrderReturn, updateOrderStatus } from "../orders";
import { createFakeGateway, FAKE_GATEWAY_ID } from "../payments/gateways/testing";
import { processRefund } from "../payments/refund-service";
import { bulkFulfillOrders, bulkShipOrders } from "./bulk";
import { markOrderDelivered } from "./delivery-outcomes";
import { recordOrderFulfilment, voidOrderFulfilment } from "./ledger";
import { sendParcelAgain, takeParcelBack } from "./parcel-back";
import { cancelCourierParcel, followParcel } from "./parcel-cancel";

const STAFF = { type: "admin" as const, id: null };
const COURIER = "acme.parcel:parcel";
const PRICE = 50_000;
const SHELF = 1_000;

export const REFUNDED_UNITS_STORE = `
  INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('p_kurta', 'Kurta', 'kurta', ${PRICE}, 1), ('p_mug', 'Mug', 'mug', ${PRICE}, 1);
  INSERT INTO product_variants (id, product_id, sku, price_minor, stock, reserved_stock, stock_version, is_default, track_inventory)
    VALUES ('v_kurta', 'p_kurta', 'KURTA', ${PRICE}, ${SHELF}, 0, 0, 1, 1), ('v_mug', 'p_mug', 'MUG', ${PRICE}, ${SHELF}, 0, 0, 1, 1);
  INSERT INTO delivery_providers (id, name, type, is_active, credentials, config) VALUES ('prov_1', 'Parcel', '${COURIER}', 1, '{}', '{}');`;

type Sku = "kurta" | "mug";
const SKUS = ["kurta", "mug"] as const;
type Units = Partial<Record<Sku, number>>;

/** A confirmed order paid online, its units held, with a delivery charge the walk never refunds. */
export function refundedUnitsOrder(id: string, units: Units): string {
  const lines = SKUS.flatMap((sku) => units[sku] ? [[sku, units[sku]] as const] : []);
  const goods = lines.reduce((sum, [, quantity]) => sum + quantity * PRICE, 0);
  const total = goods + 6_000;
  return `
    INSERT INTO orders (id, customer_name, customer_phone, shipping_address, city, zone, city_name, zone_name, requires_shipping, currency_code, currency_decimal_places,
      subtotal_amount_minor, shipping_amount_minor, total_amount_minor, status, payment_method, payment_status, paid_amount_minor, balance_due_minor, inventory_pool, inventory_action)
    VALUES ('${id}', 'Rahim', '+8801712345601', 'Road', 'c', 'z', 'Dhaka', 'North', 1, 'BDT', 2,
      ${goods}, 6000, ${total}, 'confirmed', '${FAKE_GATEWAY_ID}', 'paid', ${total}, 0, 'regular', 'reserved');
    INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status, provider_ref, provider_secondary_ref)
    VALUES ('${id}_paid', '${id}', ${total}, 'BDT', '${FAKE_GATEWAY_ID}', 'full', 'succeeded', 'gw_${id}', 'txn_${id}');
    ${lines.map(([sku, quantity]) => `
    INSERT INTO order_items (id, order_id, product_id, variant_id, quantity, fulfilled_quantity, fulfillment_type, product_name, inventory_tracked, unit_price_minor, line_subtotal_minor)
    VALUES ('${id}_${sku}', '${id}', 'p_${sku}', 'v_${sku}', ${quantity}, 0, 'ship', '${sku}', 1, ${PRICE}, ${quantity * PRICE});
    ${seedOrderReservationSql({ orderId: id, variantId: `v_${sku}`, quantity })}`).join("")}`;
}

const key = (what: string) => `${what}-${crypto.randomUUID()}`;
/** What the courier was told to carry. */
const booked: Array<number | null> = [];
/** The cash each booking asked the rider to collect, in minor units. */
export const cashAsked: number[] = [];
const bookedParcels: string[] = [];
export const gateway = createFakeGateway();
export const inTransit: Courier["trackShipment"] = async () => ({ status: "in_transit", rawStatus: "In transit", updatedAt: "2026-01-01T00:00:00.000Z" });
/** What the courier answers when it is asked to cancel, and where the parcel is; a test sets others. */
export const courier: { cancel: NonNullable<Courier["cancelShipment"]>; track: Courier["trackShipment"] } = { cancel: async () => ({ outcome: "cancelled" }), track: inTransit };
const couriers = createCourierProviders([{
  id: COURIER, label: "Parcel", countries: ["BD"], bookingOptions: [],
  setup: async (provider) => ({ settings: {}, readiness: getDeliveryProviderReadinessSummary({ type: provider.type, activationBlockers: [], isActive: provider.isActive }) }),
  createShipment: async (input) => {
    booked.push(input.itemCount);
    cashAsked.push(input.codAmountMinor);
    bookedParcels.push(input.idempotencyKey);
    return { externalId: key("X"), trackingId: key("T"), status: "pending" as const, rawStatus: "Pending", chargeMinor: null, label: null };
  },
  trackShipment: (input, call) => courier.track(input, call),
  cancelShipment: (input, call) => courier.cancel(input, call),
  testConnection: async () => ({ ok: true, message: "" }),
}]);

const linesOf = (id: string, units: Units) => SKUS.flatMap((sku) => units[sku] ? [{ id: `${id}_${sku}`, quantity: units[sku] }] : []);
/** Gives back what the units cost, or `amountMinor`. */
export const refund = (db: Database, id: string, units: Units, options: { declined?: true; amountMinor?: number; goodwill?: true } = {}) => {
  if (options.declined) gateway.state.refundError = new ProviderError("declined", "The refund window has closed.", { code: "window_closed" });
  const lines = linesOf(id, units);
  return processRefund(db, {
    orderId: id, amountMinor: options.amountMinor ?? lines.reduce((sum, line) => sum + line.quantity * PRICE, 0), reason: "requested_by_customer", requestKey: key("refund"), manualSettlementConfirmed: true, ...(options.goodwill ? { goodwill: true } : {}),
    lines: lines.map((line) => ({ orderItemId: line.id, quantity: line.quantity })),
  }, undefined, gateway.providers);
};
/** Mark as sent: every unit left, or these. */
export const send = (db: Database, id: string, units?: Units) => recordOrderFulfilment(db, id, {
  kind: "ship", requestKey: key("send"), ...(units ? { lines: linesOf(id, units).map((line) => ({ itemId: line.id, quantity: line.quantity })) } : {}),
}, STAFF);
const sendInBulk = async (db: Database, id: string) => (await bulkFulfillOrders(db, [id], {}))[0]!;
const book = async (db: Database, id: string) => (await bulkShipOrders(db, [id], "prov_1", {}, undefined, couriers))[0]!;
/** Books what is left, and answers the parcel. */
export async function bookParcel(db: Database, id: string): Promise<string> {
  const answer = await book(db, id);
  // A refusal in its own words, not "expected true".
  expect(answer.success ? "booked" : answer, `the booking of ${id}`).toBe("booked");
  return bookedParcels.at(-1)!;
}
/** Staff press Cancel booking. */
export const cancelBooking = (db: Database, id: string, shipmentId: string) => cancelCourierParcel(db, { orderId: id, shipmentId, actorId: null, couriers });
/** The courier's push, applied as its webhook applies it. */
export async function push(db: Database, shipmentId: string, status: CourierShipmentStatus, rawStatus: string = status) {
  const applied = await applyCourierReport(db, shipmentId, { status, rawStatus });
  if (applied.outcome === "applied") await followParcel(db, shipmentId, applied.status);
  return applied.outcome;
}

/** The whole of an order as its own rows say it. */
export async function readOrder(db: Database, id: string) {
  const [order, lines, refunds, returns, stock] = await Promise.all([
    db.select({ status: orders.status, badge: orders.fulfillmentStatus, stock: orders.inventoryAction, version: orders.version, heldMinor: orders.paidAmountMinor }).from(orders).where(eq(orders.id, id)).get(),
    db.select({ id: orderItems.id, quantity: orderItems.quantity, sent: orderItems.fulfilledQuantity, left: unitsLeftSql() }).from(orderItems).where(eq(orderItems.orderId, id)).orderBy(orderItems.id),
    db.select({ item: orderRefundLines.orderItemId, units: orderRefundLines.quantity, back: orderRefundLines.backQuantity, state: orderRefunds.status, cheaper: orderRefunds.priceReduction }).from(orderRefundLines)
      .innerJoin(orderRefunds, eq(orderRefunds.id, orderRefundLines.refundId)).where(eq(orderRefundLines.orderId, id)),
    db.select({ item: orderReturnLines.orderItemId, units: orderReturnLines.receivedQuantity, state: orderReturns.status }).from(orderReturnLines)
      .innerJoin(orderReturns, eq(orderReturns.id, orderReturnLines.returnId)).where(eq(orderReturnLines.orderId, id)),
    db.select({ id: productVariants.id, onHand: productVariants.stock, reserved: productVariants.reservedStock }).from(productVariants),
  ]);
  // A price reduction took off the order only units that were back, until all the money is.
  const off = (row: (typeof refunds)[number]) => row.cheaper && order!.heldMinor > 0 ? row.back : row.units;
  const sum = (rows: ReadonlyArray<{ item: string; units: number }>, item: string) => rows.reduce((total, row) => total + (row.item === item ? row.units : 0), 0);
  return {
    ...order!,
    lines: Object.fromEntries(lines.map((line) => [line.id.slice(id.length + 1), {
      quantity: line.quantity,
      sent: line.sent,
      left: line.left,
      refunded: Math.min(line.quantity, sum(refunds.filter((row) => row.state !== "failed").map((row) => ({ item: row.item, units: off(row) })), line.id)),
      back: sum(returns.filter((row) => row.state !== "cancelled" && row.state !== "rejected"), line.id),
    }])),
    shelf: Object.fromEntries(stock.map((row) => [row.id.slice(2), { onHand: row.onHand - SHELF, reserved: row.reserved }])),
  };
}

/** The buyer sends these back: asked, accepted, received and on the shelf again. */
export async function sendBack(db: Database, id: string, units: Units) {
  const { version: expectedOrderVersion } = await readOrder(db, id);
  const { returnId } = await createOrderReturn(db, id, {
    commandKey: key("return-create"), expectedOrderVersion, reason: "Size", lines: linesOf(id, units).map((line) => ({ orderItemId: line.id, quantity: line.quantity })),
  }, STAFF);
  const asked = await getOrderReturn(db, id, returnId);
  // What came back from the door of an order not delivered yet is approved as it is recorded.
  const { version } = asked.status === "approved" ? asked : await approveOrderReturn(db, id, returnId, {
    commandKey: key("return-approve"), expectedVersion: asked.version, lines: asked.lines.map((line) => ({ lineId: line.id, approvedQuantity: line.requestedQuantity, rejectedQuantity: 0 })),
  }, STAFF);
  await receiveOrderReturn(db, id, returnId, {
    commandKey: key("return-receive"), expectedVersion: version,
    lines: asked.lines.map((line) => ({ lineId: line.id, receivedQuantity: line.requestedQuantity, restockQuantity: line.requestedQuantity, damagedQuantity: 0 })),
  }, STAFF);
}

/** Two of one, one refunded by name: each way of sending takes the one that is left. */
export async function assertEachWayOfSendingLeavesTheRefundedUnit(db: Database, open: (sql: string) => Promise<unknown>) {
  const ways: Array<[string, (id: string) => Promise<unknown>]> = [
    ["mark as sent", (id) => send(db, id)],
    ["bulk mark as sent", async (id) => expect(await sendInBulk(db, id)).toMatchObject({ success: true })],
    ["book a courier", async (id) => {
      expect((await readParcel(db, id)).itemCount).toBe(1);
      booked.length = 0;
      expect(await book(db, id)).toMatchObject({ success: true });
      expect(booked).toEqual([1]);
    }],
  ];
  for (const [index, [name, take]] of ways.entries()) {
    const id = `way_${index}`;
    await open(refundedUnitsOrder(id, { kurta: 2 }));
    await refund(db, id, { kurta: 1 });
    // The unit that stays is on sale again at once.
    expect(await readOrder(db, id), name).toMatchObject({ status: "confirmed", lines: { kurta: { left: 1 } }, shelf: { kurta: { onHand: 0 - index, reserved: 1 } } });
    await expect(send(db, id, { kurta: 2 }), name).rejects.toMatchObject({ status: 409 });
    await take(id);
    expect(await readOrder(db, id), name).toMatchObject({
      status: "shipped", badge: "complete", stock: "deducted", lines: { kurta: { sent: 1, left: 0 } }, shelf: { kurta: { onHand: -index - 1, reserved: 0 } },
    });
    // Nothing is left for anybody.
    await expect(send(db, id), name).rejects.toThrow("left to send");
  }
}

/** One refunds and one sends at the same moment, whoever is first: never more leaves than was not refunded before it. */
export async function assertRacesNeverSendARefundedUnit(db: Database, open: (sql: string) => Promise<unknown>, rounds: number) {
  const seen = new Set<string>();
  for (let round = 0; round < rounds; round += 1) {
    const id = `race_${round}`;
    await open(refundedUnitsOrder(id, { kurta: 2 }));
    const [refunded, sent] = await Promise.allSettled([refund(db, id, { kurta: 1 }), round % 2 ? send(db, id, { kurta: 2 }) : book(db, id)]);
    for (const outcome of [refunded, sent]) if (outcome.status === "rejected") expect(outcome.reason, String(outcome.reason)).toBeInstanceOf(AppError);
    const { lines: { kurta }, shelf } = await readOrder(db, id);
    const refundFirst = refunded.status === "fulfilled" && kurta!.sent < 2;
    seen.add(refunded.status === "fulfilled" ? (kurta!.sent === 2 ? "sent, then refunded" : "refunded, then sent") : "refund refused");
    // Two went only when the refund came after them, or not at all.
    if (refundFirst) expect(kurta!.sent + kurta!.refunded, id).toBeLessThanOrEqual(2);
    expect(kurta!.left, id).toBe(Math.max(0, 2 - kurta!.sent - kurta!.refunded));
    expect(shelf.kurta!.reserved, id).toBeGreaterThanOrEqual(0);
    // The next round reads its own stock: what this order still holds goes.
    if (kurta!.left > 0) await send(db, id);
  }
  return seen;
}

/** A booked parcel is cancelled by staff and by the courier's own push, whoever is first, after some of its units were refunded: they are back once, and only the paid ones go again. */
export async function assertCancelledBookingComesBackOnce(db: Database, open: (sql: string) => Promise<unknown>) {
  let onHand = 0;
  for (const [index, [first, second]] of [[cancelBooking, push], [push, cancelBooking]].entries()) {
    for (const refunded of [0, 1, 2]) {
      const id = `cancel_${index}_${refunded}`;
      await open(refundedUnitsOrder(id, { kurta: 2 }));
      const parcel = await bookParcel(db, id);
      if (refunded) await refund(db, id, { kurta: refunded });
      const ask = (way: typeof cancelBooking | typeof push | undefined) => way === push ? push(db, parcel, "cancelled") : cancelBooking(db, id, parcel);
      await ask(first);
      const back = await readOrder(db, id);
      expect(back, id).toMatchObject({ status: "confirmed", lines: { kurta: { sent: 0, left: 2 - refunded } }, shelf: { kurta: { onHand, reserved: 2 - refunded } } });
      await Promise.resolve(ask(second)).catch((error: unknown) => { if (!(error instanceof AppError)) throw error; });
      expect(await readOrder(db, id), id).toEqual(back);
      if (refunded === 2) continue;
      await send(db, id);
      onHand -= 2 - refunded;
      // The refunded unit stays for good, whatever was sent since.
      expect(await readOrder(db, id), id).toMatchObject({ status: "shipped", badge: "complete", lines: { kurta: { sent: 2 - refunded, left: 0 } }, shelf: { kurta: { onHand, reserved: 0 } } });
    }
  }
}

/** Staff press and the courier picks up at the same moment: either the units are back and the parcel is cancelled, or neither. */
export async function assertCancelRacesPickup(db: Database, open: (sql: string) => Promise<unknown>, rounds: number) {
  for (let round = 0; round < rounds; round += 1) {
    const id = `pickup_${round}`;
    await open(refundedUnitsOrder(id, { kurta: 1 }));
    const parcel = await bookParcel(db, id);
    courier.cancel = async () => {
      if (round % 3) await new Promise((resolve) => setTimeout(resolve, round % 3 * 4));
      return { outcome: "cancelled" };
    };
    const moved = applyCourierReport(db, parcel, { status: "picked_up", rawStatus: "picked_up" });
    const pressed = cancelBooking(db, id, parcel).then((answer) => answer.outcome, (error: unknown) => { if (error instanceof AppError) return "refused before asking"; throw error; });
    await moved;
    const outcome = await pressed;
    const order = await readOrder(db, id);
    if (outcome === "cancelled") expect(order, id).toMatchObject({ status: "confirmed", lines: { kurta: { sent: 0 } } });
    else expect(order, `${id} ${outcome}`).toMatchObject({ status: "shipped", lines: { kurta: { sent: 1 } } });
  }
  courier.cancel = async () => ({ outcome: "cancelled" });
}

/**
 * The rule in words, kept apart from the code's own sums:
 *
 * - The buyer paid for the units ordered, less those a refund gave back what they cost, and,
 *   once all the money is back, less those a refund only made cheaper before.
 * - What they paid for and is neither with them nor with a courier is still to be
 *   sent, or owed in money. A parcel on its way back is with the courier until it is there.
 * - Money is owed for a unit they sent back, unless a refund was made for it: a
 *   refund is for units already back and owed first.
 * - A refund that gives less than its units cost pays first for those of them
 *   that are back; what it falls short there stays owed. The others it only
 *   makes cheaper, and nothing about what is sent changes.
 * - A refund that names nothing keeps no unit in the store, and pays for what
 *   came back or comes back later.
 */
class Bought {
  /** Of the units sent back, those a refund was made for. */
  private settled = 0;
  private refunded = 0;
  /** Price reductions of units still bought: what they took off, and how many units they named. */
  private cheaper: number[] = [];
  private cheaperNamed = 0;
  /** What refunds fell short of for units that were back. */
  private stillOwed = 0;
  private allBack = false;
  constructor(private readonly ordered: number) {}
  owedUnits(line: { sent: number; back: number }): number {
    return Math.min(this.missing(line), Math.max(0, line.back - this.settled));
  }
  toSend(line: { sent: number; back: number }): number {
    return this.missing(line) - this.owedUnits(line);
  }
  /** Units paid for that the buyer does not have. */
  missing(line: { sent: number; back: number }): number {
    return Math.max(0, this.ordered - this.refunded - (line.sent - line.back));
  }
  notRefunded(): number { return this.ordered - this.refunded; }
  /** Of units still bought, at most those named are cheaper; the first to go are among them. */
  private share(minor: number, units: number): number {
    const named = Math.min(this.cheaperNamed, this.ordered - this.refunded);
    return named === 0 ? 0 : Math.floor(minor * Math.min(units, named) / named);
  }
  /** What `units` more cost the buyer now. */
  cost(units: number): number {
    return units * PRICE - this.share(this.cheaper.reduce((sum, minor) => sum + minor, 0), units);
  }
  /** `last`: it gives all the store still holds. */
  refund(units: number, line: { sent: number; back: number }, minor = this.cost(units), last = false): void {
    const back = Math.min(units, this.owedUnits(line));
    const forBack = Math.min(minor, this.cost(back));
    const off = minor < this.cost(units) && !last ? back : units;
    this.stillOwed += this.cost(back) - forBack;
    let taken = off * PRICE - this.cost(off);
    this.settled += back;
    this.refunded += off;
    this.cheaper = this.cheaper.map((each) => {
      const part = Math.min(each, taken);
      taken -= part;
      return each - part;
    });
    if (off < units) {
      this.cheaper.push(minor - forBack);
      this.cheaperNamed += units - off;
    }
  }
  /** All the money went back: nothing is owed any more, and nobody paid for the units made cheaper. */
  allPaidBack(): void {
    this.allBack = true;
    this.refunded = Math.min(this.ordered, this.refunded + this.cheaperNamed);
    this.cheaperNamed = 0;
  }
  /** What is owed for units sent back: their price, less their share of what made them cheaper. */
  owedMinor(line: { sent: number; back: number }): number {
    const units = this.owedUnits(line);
    return this.allBack ? 0 : this.stillOwed + units * PRICE - this.cheaper.reduce((sum, minor) => sum + this.share(minor, units), 0);
  }
}

/** Random orders through every move; after each, what may leave, what is held and what stands on the shelf are the model's. */
export async function assertRefundedUnitsWalk(db: Database, open: (sql: string) => Promise<unknown>, input: { seed: number; orders: number; steps: number }) {
  let state = input.seed;
  const random = (below: number) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
    return state % below;
  };
  const done: Record<string, number> = {};
  const shelf = { kurta: 0, mug: 0 };
  const before = (await readOrderShelf(db));
  for (let n = 0; n < input.orders; n += 1) {
    const id = `walk_${input.seed}_${n}`;
    const ordered: Units = { kurta: 1 + random(4), ...(random(2) ? { mug: 1 + random(3) } : {}) };
    await open(refundedUnitsOrder(id, ordered));
    const log: string[] = [];
    // Given back naming nothing: it settles what comes back.
    let byAmount = 0;
    const bought = Object.fromEntries(Object.entries(ordered).map(([sku, units]) => [sku, new Bought(units!)]));
    for (let step = 0; step < input.steps; step += 1) {
      const now = await readOrder(db, id);
      const some = (most: (line: (typeof now.lines)[string]) => number): Units => Object.fromEntries(Object.entries(now.lines)
        .map(([sku, line]) => [sku, random(Math.max(0, most(line)) + 1)] as const).filter(([, units]) => units > 0));
      const pickSome = (units: Units) => Object.keys(units).length > 0 ? units : null;
      const parcelsIn = async (state: "pending" | "returning") => (await db.select({ id: deliveryShipments.id }).from(deliveryShipments)
        .where(and(eq(deliveryShipments.orderId, id), eq(deliveryShipments.status, state))).orderBy(deliveryShipments.id).all()).map((parcel) => parcel.id);
      const moves: Record<string, () => Promise<unknown>> = {
        async refundUnits() {
          const units = now.heldMinor > 0 ? pickSome(some((line) => line.quantity - line.refunded)) : null;
          if (!units) return "skip";
          const minor = Object.entries(units).reduce((sum, [sku, count]) => sum + bought[sku]!.cost(count!), 0);
          await refund(db, id, units, { amountMinor: minor });
          for (const [sku, count] of Object.entries(units)) bought[sku]!.refund(count!, now.lines[sku]!);
          return units;
        },
        /** Less than one unit's price. */
        async refundPart() {
          const units = now.heldMinor > 0 ? pickSome(some((line) => line.quantity - line.refunded)) : null;
          const [sku, count] = Object.entries(units ?? {})[0] ?? [];
          if (!sku || !count || bought[sku]!.cost(count) <= 9_000) return "skip";
          await refund(db, id, { [sku]: count }, { amountMinor: 9_000 });
          bought[sku]!.refund(count, now.lines[sku]!, 9_000, now.heldMinor === 9_000);
          return { [sku]: count };
        },
        /** Naming no item: some of the money, or all that is left of it. */
        async refundPlain() {
          if (now.heldMinor <= 7_000 || Object.values(now.lines).every((line) => line.refunded === line.quantity)) return "skip";
          await processRefund(db, { orderId: id, amountMinor: 7_000, reason: "requested_by_customer", requestKey: key("refund") }, undefined, gateway.providers);
          byAmount += 7_000;
          return "some";
        },
        async refundRest() {
          if (now.heldMinor === 0 || random(3)) return "skip";
          await processRefund(db, { orderId: id, amountMinor: now.heldMinor, reason: "requested_by_customer", requestKey: key("refund") }, undefined, gateway.providers);
          return "all";
        },
        async refundDeclined() {
          const units = now.heldMinor > 0 ? pickSome(some((line) => line.quantity - line.refunded)) : null;
          if (!units) return "skip";
          await refund(db, id, units, { declined: true }).then(() => { throw new Error("a declined refund went through"); }, () => undefined);
          return units;
        },
        /** The delivery charge too, once every unit is refunded: nothing sent, the order closes. */
        async refundDelivery() {
          if (Object.values(now.lines).some((line) => line.refunded < line.quantity)) return "skip";
          await processRefund(db, { orderId: id, reason: "requested_by_customer", requestKey: key("refund") }, undefined, gateway.providers);
          return "all";
        },
        // Sometimes more than is left, which must be refused.
        async sendSome() {
          const units = pickSome(some((line) => line.left + (random(4) === 0 ? 1 : 0)));
          if (!units) return "skip";
          const tooMany = Object.entries(units).some(([sku, count]) => count! > now.lines[sku]!.left);
          const outcome = await send(db, id, units).then(() => "sent", (error: unknown) => { if (error instanceof AppError) return "refused"; throw error; });
          if (tooMany) expect(outcome, `${id} sent more than was left`).toBe("refused");
          if (outcome === "refused") throw new AppError(409, "refused", "refused");
          return units;
        },
        sendRest: () => send(db, id),
        async bookCourier() {
          const result = await book(db, id);
          if (!result.success) throw new AppError(409, "refused", result.error ?? "refused");
          return result.shipmentId;
        },
        async takeBack() {
          const parcel = await db.select({ id: orderFulfillments.id }).from(orderFulfillments).innerJoin(deliveryShipments, eq(deliveryShipments.id, orderFulfillments.shipmentId))
            .where(eq(orderFulfillments.orderId, id)).orderBy(orderFulfillments.id).all();
          if (parcel.length === 0) return "skip";
          return (await voidOrderFulfilment(db, id, parcel[random(parcel.length)]!.id)).replayed ? "skip" : "taken back";
        },
        /** Asked by staff, said by the courier, or both, whoever is first. */
        async cancelBooking() {
          const parcels = await parcelsIn("pending");
          if (parcels.length === 0 || !["confirmed", "shipped"].includes(now.status)) return "skip";
          const parcel = parcels[random(parcels.length)]!;
          const ways = [[cancelBooking], [push], [cancelBooking, push], [push, cancelBooking]][random(4)]!;
          await (ways[0] === push ? push(db, parcel, "cancelled") : cancelBooking(db, id, parcel));
          if (ways[1]) await (ways[1] === push ? push(db, parcel, "cancelled") : cancelBooking(db, id, parcel).catch((error: unknown) => { if (!(error instanceof AppError)) throw error; }));
          return ways.map((way) => way.name).join(", then ");
        },
        /** The courier brings a booked parcel back, and may call it cancelled on the way: its units are nowhere to be sent from yet. */
        async comeBack() {
          const parcels = await parcelsIn("pending");
          if (parcels.length === 0 || !["confirmed", "shipped"].includes(now.status)) return "skip";
          const parcel = parcels[random(parcels.length)]!;
          await push(db, parcel, "returning");
          if (random(2)) await push(db, parcel, "cancelled");
          const { lines, shelf: onShelf } = await readOrder(db, id);
          expect({ lines, onShelf }, `${id} came back before it did`).toEqual({ lines: now.lines, onShelf: now.shelf });
          return parcel;
        },
        /** It is there: the courier may say so, and staff do. */
        async arriveBack() {
          const [parcel] = await parcelsIn("returning");
          if (!parcel) return "skip";
          if (random(2)) await push(db, parcel, "returned");
          return random(2) ? (await takeParcelBack(db, { orderId: id, shipmentId: parcel, actorId: null })).outcome : `again: ${(await sendParcelAgain(db, { orderId: id, shipmentId: parcel, actorId: null })).outcome}`;
        },
        deliver: () => markOrderDelivered(db, id),
        async sendBack() {
          const units = pickSome(some((line) => line.sent - line.back));
          if (!units) return "skip";
          await sendBack(db, id, units);
          return units;
        },
        cancel: () => updateOrderStatus(db, id, "cancelled"),
      };
      // Orders get as far as the buyer's return.
      const likely = now.status === "shipped" ? "deliver" : now.status === "delivered" ? "sendBack" : "sendSome";
      const names = [...Object.keys(moves), likely, likely, likely, ...(now.status === "shipped" ? ["comeBack", "arriveBack", "arriveBack"] : [])];
      const name = names[random(names.length)]!;
      let detail: unknown;
      try {
        detail = await moves[name]!();
      } catch (error) {
        if (!(error instanceof AppError)) throw new Error(`${id} ${name} after ${log.join(" | ")}: ${(error as Error).stack}`);
        detail = `refused: ${error.message}`;
      }
      const refused = detail === "skip" || (typeof detail === "string" && detail.startsWith("refused"));
      if (!refused) done[name] = (done[name] ?? 0) + 1;
      log.push(`${name} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
      const after = await readOrder(db, id);
      if (after.heldMinor === 0) for (const each of Object.values(bought)) each.allPaidBack();
      const at = `${id}: ${log.join(" | ")}\n${JSON.stringify(after)}`;
      for (const [sku, line] of Object.entries(after.lines)) {
        const closed = after.status === "cancelled";
        expect(line.left, `${sku} to send, ${at}`).toBe(bought[sku]!.toSend(line));
        // Sent now and never before: within what was left.
        if (line.sent > now.lines[sku]!.sent) expect(line.sent - now.lines[sku]!.sent, `${sku} sent, ${at}`).toBeLessThanOrEqual(now.lines[sku]!.left);
        // On the shelf: all but what is out. Held: what may still leave, while the order is open.
        // With all the money back the rest is on sale again; of that, the order holds only what a parcel brought back since.
        const own = { onHand: after.shelf[sku]!.onHand - before[sku]!.onHand - shelf[sku as Sku], reserved: after.shelf[sku]!.reserved - before[sku]!.reserved };
        const held = closed || after.stock !== "reserved" ? 0 : after.heldMinor > 0 ? line.left : Math.min(line.left, own.reserved);
        expect(own, `${sku} stock, ${at}`).toEqual({ onHand: line.back - line.sent, reserved: held });
      }
      // Nobody loses a unit and its money: what they paid for and do not have is to be sent, or owed.
      expect((await getOrderDetails(db, id))!.refundDue, `owed, ${at}`)
        .toBe(Math.min(after.heldMinor, Math.max(0, Object.entries(after.lines).reduce((sum, [sku, line]) => sum + bought[sku]!.owedMinor(line), 0) - byAmount)) / 100);
      if (after.status !== "cancelled") {
        const rows = Object.values(after.lines);
        const badge = rows.every((line) => line.left === 0) ? (rows.some((line) => line.sent > 0) ? "complete" : "refunded") : rows.every((line) => line.sent === 0) ? "pending" : "partial";
        expect(after.badge, `badge, ${at}`).toBe(badge);
        // Nothing left and something sent: the order has gone on.
        if (rows.every((line) => line.left === 0) && rows.some((line) => line.sent > 0)) expect(after.status, `status, ${at}`).not.toBe("confirmed");
      }
    }
    // The next order starts from the shelf this one leaves, holding nothing.
    const end = await readOrder(db, id);
    if (end.stock === "reserved" && Object.values(end.lines).some((line) => line.left > 0)) await send(db, id);
    const last = await readOrder(db, id);
    for (const [sku, line] of Object.entries(last.lines)) shelf[sku as Sku] += line.back - line.sent;
  }
  return done;
}

/** Every sequence of `events` in which each keeps after those it `needs`. */
function sequences<Name extends string>(events: readonly Name[], needs: Partial<Record<Name, readonly Name[]>>): Name[][] {
  const all: Name[][] = [];
  const go = (so: Name[]) => {
    if (so.length === events.length) all.push(so);
    for (const next of events) if (!so.includes(next) && (needs[next] ?? []).every((first) => so.includes(first))) go([...so, next]);
  };
  go([]);
  return all;
}

/**
 * The same things happen to an order, noted in every order staff could note
 * them: what is still to send, what stands on the shelf, and what is owed for
 * what the buyer sends back in the end come out the same. (Made cheaper first,
 * the unit refunded would be the cheaper one: that is another refund.)
 */
export async function assertOrderOfNotesChangesNothing(db: Database, open: (sql: string) => Promise<unknown>) {
  type Event = "send one" | "send another" | "the first comes back undelivered" | "refund one" | "make one cheaper";
  const events: readonly Event[] = ["send one", "send another", "the first comes back undelivered", "refund one", "make one cheaper"];
  const stock = async () => (await readOrderShelf(db)).kurta!;
  for (const [n, order] of sequences<Event>(events, { "the first comes back undelivered": ["send one"], "make one cheaper": ["refund one"] }).entries()) {
    const id = `noted_${n}`;
    const at = order.join(", ");
    await open(refundedUnitsOrder(id, { kurta: 3, mug: 1 }));
    const before = await stock();
    let first = "";
    for (const event of order) {
      if (event === "send one") first = (await send(db, id, { kurta: 1 })).fulfillmentId;
      else if (event === "send another") await send(db, id, { kurta: 1 });
      else if (event === "the first comes back undelivered") await voidOrderFulfilment(db, id, first);
      else await refund(db, id, { kurta: 1 }, event === "make one cheaper" ? { amountMinor: 9_000 } : {});
    }
    // Three bought, one refunded, one out: one to send, whichever came first.
    expect(await readOrder(db, id), at).toMatchObject({ badge: "partial", lines: { kurta: { sent: 1, left: 1 } } });
    expect(await stock(), at).toEqual({ onHand: before.onHand - 1, reserved: before.reserved - 2 });
    await send(db, id);
    await markOrderDelivered(db, id);
    await sendBack(db, id, { kurta: 2 });
    expect((await getOrderDetails(db, id))!.refundDue, at).toBe((2 * PRICE - 9_000) / 100);
    expect((await readOrder(db, id)).lines.kurta, at).toMatchObject({ left: 0 });
  }
}

async function readOrderShelf(db: Database) {
  const rows = await db.select({ id: productVariants.id, onHand: productVariants.stock, reserved: productVariants.reservedStock }).from(productVariants);
  return Object.fromEntries(rows.map((row) => [row.id.slice(2), { onHand: row.onHand - SHELF, reserved: row.reserved }]));
}
