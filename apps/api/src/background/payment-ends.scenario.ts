// Test-only: how a payment ends, over any database. A provider that keeps
// its own books (`createEndsProvider`), and a seeded random walk over one
// order's life (`walkPaymentEnds`): payments the store asked for arrive in
// time, late, twice, in part, for an edited, cancelled or paid order, or are
// held; a buyer pays and closes the browser, and no notice ever says so;
// staff edit, cancel, take cash and refund meanwhile; the provider
// answers a refund now, later, never or with a refusal. After every step and
// at the end, every amount the provider holds of the buyer's is on the order,
// on its way back, or on a list staff see. The database fails too, at any
// call and most of all at each one after the provider answered: before it
// ran, or after it committed with its answer lost, once or until the run
// ends. No refund the provider has is ever recorded as failed. Shared by the D1 and PostgreSQL
// tests (the notification sender, the event flush and the app gateways are
// mocked there: `vi.mock` binds to its own test file).
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { expect } from "vitest";
import { AppError } from "@scalius/core/errors";
import { approveOrderReturn, archiveStaleIncompleteOrders, createOrderReturn, getOrderReturn, listOrders, receiveOrderReturn, updateOrderStatus } from "@scalius/core/modules/orders";
import {
  applyProviderRefundChanges,
  captureAuthorizedPayment,
  createPaymentProviders,
  deriveOrderPaymentState,
  lateMoneyOnItsWay,
  latePaymentOf,
  beyondForLateMoney,
  listLateMoney,
  isSetAside,
  orderDisputeLedgerRead,
  processRefund,
  reconcileDueRefundAttempts,
  recordOrderPayment,
  type PaymentEvent,
  type PaymentGateway,
  type PaymentProviders,
} from "@scalius/core/modules/payments";
import { processCodAction, recordOrderFulfilment, voidOrderFulfilment } from "@scalius/core/modules/fulfilment";
import { createFakeGateway, FAKE_GATEWAY_ID, seedOrderReservationSql } from "@scalius/core/testing";
import type { Database } from "@scalius/database/client";
import type { Faults } from "@scalius/database/testing/faults";
import { analyticsOrderFacts, orderItems, orderPayments, orders, paymentPlans, paymentSessionAttempts, productVariants, refundAttempts, webhookEvents } from "@scalius/database/schema";
import { beyondTotalMinorSql, writeOrderRow } from "@scalius/core/modules/order-kernel";
import { ProviderError } from "@scalius/shared/plugins/providers/kinds";
import { claimAndApplyPaymentEventNow } from "../routes/payment/payment-events";
import { drainPaymentEvents } from "./payment-events";

export const ENDS_ENV = { CREDENTIAL_ENCRYPTION_KEY: btoa("p".repeat(32)) } as unknown as Env;

type RefundAnswer = "done" | "processing" | "refused" | "lost_done" | "lost_undone";
type VoidAnswer = "done" | "refused" | "pending" | "lost";

/** The provider's word that a session was paid: the same fact in its notice and in its answer to a question. */
const paidEvent = (orderId: string, ref: string, amountMinor: number, eventId = `evt_confirmed_${ref}`): PaymentEvent => ({
  kind: "confirmed", eventType: "payment.confirmed", eventId, orderId, providerRef: ref, secondaryRef: `txn_${ref}`, amountMinor, currency: "BDT",
});

/** The provider's own books: what it took, holds and gave back, whatever the store believes. */
export function createEndsProvider(life = "one", closesPages = false) {
  const captures = new Map<string, { amountMinor: number; returnedMinor: number }>();
  const holds = new Map<string, { amountMinor: number; released: boolean }>();
  const refunds = new Map<string, { id: string; txn: string; amountMinor: number; state: "done" | "processing" | "refused" }>();
  const next = { refund: "done" as RefundAnswer, void: "done" as VoidAnswer, asked: "done" as "done" | "lost", refundIdRepeats: false, capturesWhole: false };
  const calls = { refunds: 0, voids: 0 };
  /** Payments no notice ever told of: the provider says so only when it is asked. */
  const silent = new Set<string>();
  /** Pages the provider closed: nobody can pay them. */
  const closedPages = new Set<string>();
  /** Reports the store has not taken: the provider sends each again. */
  const unanswered = new Map<string, PaymentEvent>();
  /** Refunds (by key) turned back after they completed, which the store has not taken yet. */
  const turnedBack = new Set<string>();
  /** Runs as the provider answers a call. */
  const on = { answered: () => {} };
  const settle = (refund: { txn: string; amountMinor: number; state: string }, state: "done" | "refused") => {
    if (refund.state === "done") return;
    refund.state = state;
    if (state === "done") captures.get(refund.txn)!.returnedMinor += refund.amountMinor;
  };
  const fake = createFakeGateway();
  const gateway: PaymentGateway = {
    ...fake.gateway,
    capabilities: ["manualCapture"],
    async queryPayment({ providerRef, orderId }) {
      on.answered();
      if (next.asked === "lost") throw new ProviderError("retryable", "timed out");
      const capture = captures.get(providerRef);
      return capture ? { providerStatus: "paid", event: paidEvent(orderId, providerRef, capture.amountMinor) } : { providerStatus: "open" };
    },
    cancelSession: closesPages ? async ({ providerRef }) => {
      on.answered();
      if (next.asked === "lost") throw new ProviderError("retryable", "timed out");
      if (captures.has(providerRef)) return { status: "paid" };
      closedPages.add(providerRef);
      return { status: "cancelled" };
    } : undefined,
    async refund(input) {
      calls.refunds += 1;
      let refund = refunds.get(input.idempotencyKey);
      if (!refund) {
        on.answered();
        if (next.refund === "refused") throw new ProviderError("declined", "Refund refused");
        if (next.refund === "lost_undone") throw new ProviderError("retryable", "timed out", { uncertain: true });
        // A provider may answer every refund of a payment with the payment's own id.
        refund = { id: next.refundIdRepeats ? input.secondaryRef! : `re_${life}_${refunds.size + 1}`, txn: input.secondaryRef!.replace(/^txn_/, ""), amountMinor: input.amountMinor, state: "processing" };
        refunds.set(input.idempotencyKey, refund);
        if (next.refund !== "processing") settle(refund, "done");
        if (next.refund === "lost_done") throw new ProviderError("retryable", "timed out", { uncertain: true });
      }
      return refund.state === "done"
        ? { refundId: refund.id, outcome: "accepted", providerStatus: "succeeded" }
        : { refundId: refund.id, outcome: "processing", providerStatus: "pending" };
    },
    async refundStatus(input) {
      const refund = refunds.get(input.idempotencyKey);
      if (!refund) return { outcome: "rejected", providerStatus: "not_found", error: "No such refund" };
      if (refund.state === "done") return { outcome: "accepted", providerRefundId: refund.id, providerStatus: "succeeded" };
      if (refund.state === "refused") return { outcome: "rejected", providerRefundId: refund.id, providerStatus: "failed" };
      return { outcome: "processing", providerRefundId: refund.id, providerStatus: "pending" };
    },
    listRefunds: async () => [],
    async capture(input) {
      const hold = holds.get(input.providerRef)!;
      const amountMinor = next.capturesWhole ? hold.amountMinor : input.amountMinor;
      captures.set(input.providerRef, { amountMinor, returnedMinor: 0 });
      return { status: "event", event: paidEvent(input.orderId, input.providerRef, amountMinor) };
    },
    async void(input) {
      calls.voids += 1;
      on.answered();
      const hold = holds.get(input.providerRef);
      if (next.void === "refused") return { status: "declined", reason: "The hold cannot be released" };
      if (next.void === "lost") throw new ProviderError("retryable", "timed out", { uncertain: true });
      if (next.void === "pending") return { status: "pending" };
      if (hold) hold.released = true;
      return { status: "voided" };
    },
  };
  return {
    captures, holds, refunds, next, calls, unanswered, turnedBack, silent, closedPages, on, gateway,
    state: fake.state,
    providers: createPaymentProviders([gateway]),
    /** The provider ends its open refunds and answers from now on. */
    settleRefunds(state: "done" | "refused") {
      for (const refund of refunds.values()) if (refund.state === "processing") settle(refund, state);
    },
  };
}
export type EndsProvider = ReturnType<typeof createEndsProvider>;

/** Where the walk runs: a database, its request context and where the mocked gateways are read from. */
export interface EndsWorld {
  db: Database;
  ctx: ExecutionContext;
  settle(): Promise<void>;
  setProviders(providers: PaymentProviders): void;
  /** Runs plain statements, as fixtures are written. */
  exec(statements: string): unknown;
  /** The database's failures; without them it never fails. */
  faults?: Faults;
}

export interface EndsOrder {
  id: string;
  total: number;
  deposit?: number;
  method?: string;
  status?: string;
}

/** An order as checkout leaves it: unpaid, with its deposit plan when it has one. */
export async function seedEndsOrder(db: Database, order: EndsOrder) {
  await db.insert(orders).values({
    id: order.id, customerName: "Rahima", customerPhone: "+8801712345678", shippingAddress: "Road 1", city: "c", zone: "z",
    subtotalAmountMinor: order.total, totalAmountMinor: order.total, balanceDueMinor: order.total, paidAmountMinor: 0,
    paymentMethod: order.method ?? FAKE_GATEWAY_ID, paymentStatus: "unpaid", status: (order.status ?? "pending") as "pending",
    currencyCode: "BDT", currencyDecimalPlaces: 2, requiresShipping: false,
    shopCurrency: "BDT", subtotalShopMinor: order.total, shippingShopMinor: 0, discountShopMinor: 0, taxShopMinor: 0, totalShopMinor: order.total,
  });
  if (order.deposit) {
    await writeOrderRow(db, order.id, db.insert(paymentPlans).values({
      id: `plan_${order.id}`, orderId: order.id, totalAmountMinor: order.total, depositAmountMinor: order.deposit,
      balanceDueMinor: order.total - order.deposit, status: "pending",
    }));
  }
}

/** The store opened a payment with the provider for the order: what makes its money the store's own to answer for. A `page` is one the buyer was sent to. */
export async function openEndsSession(db: Database, orderId: string, ref: string, amountMinor: number, paymentType: "full" | "deposit" | "balance", page = false) {
  await writeOrderRow(db, orderId, db.insert(paymentSessionAttempts).values({
    id: `psa_${orderId}_${ref}`, attemptKey: `${page ? "payment_session" : "session"}:${orderId}:${ref}`, orderId, gateway: FAKE_GATEWAY_ID, paymentType, amountMinor, currency: "BDT",
    requestHash: "hash", status: "created", providerSessionId: ref, providerStartedAt: sql`unixepoch()`,
  }));
}

/** The provider reports a payment: its books first, then its event through the store's one intake. */
export async function providerPays(world: EndsWorld, provider: EndsProvider, input: {
  orderId: string; ref: string; amountMinor: number; paymentType?: "full" | "deposit" | "balance"; eventId?: string; kind?: "confirmed" | "authorized"; heldUntil?: string;
}) {
  const { orderId, ref, amountMinor, kind = "confirmed" } = input;
  if (kind === "confirmed" && !provider.captures.has(ref)) provider.captures.set(ref, { amountMinor, returnedMinor: 0 });
  if (kind === "authorized" && !provider.holds.has(ref)) provider.holds.set(ref, { amountMinor, released: false });
  const event: PaymentEvent = {
    ...paidEvent(orderId, ref, amountMinor, input.eventId ?? `evt_${kind}_${ref}`), kind, eventType: `payment.${kind}`, ...(input.paymentType ? { paymentType: input.paymentType } : {}), ...(input.heldUntil ? { heldUntil: input.heldUntil } : {}),
  };
  return sendReport(world, provider, event);
}

/** One report of the provider: it sends it again until the store takes it. */
async function sendReport(world: EndsWorld, provider: EndsProvider, event: PaymentEvent) {
  provider.unanswered.set(event.eventId, event);
  const outcome = await claimAndApplyPaymentEventNow({ db: world.db, env: ENDS_ENV, ctx: world.ctx, provider: FAKE_GATEWAY_ID, event, source: "webhook" });
  await world.settle();
  provider.unanswered.delete(event.eventId);
  return outcome;
}

async function resendReports(world: EndsWorld, provider: EndsProvider) {
  for (const event of [...provider.unanswered.values()]) await sendReport(world, provider, event);
  for (const key of [...provider.turnedBack]) await turnRefundBack(world, provider, key);
}

/** Every waiting event is due, every run that died has lost its lease, and the drain runs once. */
export async function drainEnds(world: EndsWorld) {
  await world.db.update(webhookEvents).set({ processedAt: sql`unixepoch() - 3600` }).where(eq(webhookEvents.status, "processing"));
  await world.db.update(paymentSessionAttempts).set({ claimExpiresAt: sql`unixepoch() - 1` }).where(inArray(paymentSessionAttempts.status, ["uncertain", "pending"]));
  await world.db.update(webhookEvents).set({ nextAttemptAt: sql`unixepoch() - 1` }).where(eq(webhookEvents.status, "retrying"));
  await world.db.update(paymentSessionAttempts).set({ updatedAt: sql`unixepoch() - 3600` }).where(eq(paymentSessionAttempts.status, "cancelling"));
  // Room for every page of the order: a real tick takes the oldest few.
  await drainPaymentEvents(world.db, ENDS_ENV, world.ctx, 50);
  await world.settle();
}

/** Two weeks pass over the order's pages: each left alone has ended, and a last question is due. */
export async function pagesEnd(world: EndsWorld, orderId: string) {
  const { db } = world;
  await db.update(paymentSessionAttempts).set({
    createdAt: sql`unixepoch() - 15 * 86400`, updatedAt: sql`unixepoch() - 15 * 86400`,
    claimExpiresAt: sql`CASE WHEN ${paymentSessionAttempts.claimExpiresAt} IS NULL THEN NULL ELSE unixepoch() - 1 END`,
  }).where(and(eq(paymentSessionAttempts.orderId, orderId), inArray(paymentSessionAttempts.status, [...PAGE_WAITS, "cancelled"])));
  const nowSeconds = Math.floor(Date.now() / 1000) + 2 * 3600;
  await archiveStaleIncompleteOrders(db, nowSeconds - 3600, { nowSeconds });
}
/** A page in one of these is asked about before it is given up. */
const PAGE_WAITS = ["created", "failed", "provider_processing", "cancelling"];
/** The references whose pages the store will still ask about. */
async function pagesToAsk(db: Database, orderId: string): Promise<Set<string>> {
  const rows = await db.select({ ref: paymentSessionAttempts.providerSessionId, status: paymentSessionAttempts.status, askAt: paymentSessionAttempts.claimExpiresAt }).from(paymentSessionAttempts)
    .where(and(eq(paymentSessionAttempts.orderId, orderId), sql`${paymentSessionAttempts.attemptKey} LIKE 'payment_session:%'`)).all();
  return new Set(rows.filter((row) => PAGE_WAITS.includes(row.status) || (row.status === "cancelled" && row.askAt !== null)).map((row) => row.ref!));
}

/** The refund reconciliation, `hours` from now (a lease or a wait has passed by then). */
export async function reconcileEnds(world: EndsWorld, provider: EndsProvider, hours = 1) {
  await reconcileDueRefundAttempts(world.db, { nowSeconds: Math.floor(Date.now() / 1000) + hours * 3600, providers: provider.providers, limit: 50 });
}

/** A refund the provider completed fails after all (the buyer's bank returned it), and it says so. */
export async function turnRefundBack(world: EndsWorld, provider: EndsProvider, key: string) {
  const refund = provider.refunds.get(key)!;
  if (refund.state === "done") provider.captures.get(refund.txn)!.returnedMinor -= refund.amountMinor;
  refund.state = "refused";
  provider.turnedBack.add(key);
  const sourceRef = `txn_${refund.txn}`;
  try {
    await applyProviderRefundChanges(world.db, { provider: FAKE_GATEWAY_ID, secondaryRef: sourceRef }, {
      providers: provider.providers,
      listed: [{ id: refund.id, succeeded: false, status: "failed", sourceRef, amountMinor: refund.amountMinor, currency: "BDT" }],
    });
  } catch (error) {
    // A run that died still holds the refund: the event is tried again.
    if (error instanceof Error && error.message.includes("still being recorded")) return;
    throw error;
  }
  provider.turnedBack.delete(key);
}

/** What the order's page says of money that came late: `asked` is staff's to return, the rest goes back by itself. */
export async function lateOnThePage(db: Database, orderId: string) {
  const payments = await db.select().from(orderPayments).where(eq(orderPayments.orderId, orderId)).all();
  const order = await db.select({ status: orders.status, beyondMinor: beyondTotalMinorSql() }).from(orders).where(eq(orders.id, orderId)).get();
  return listLateMoney(payments, await orderDisputeLedgerRead(db, orderId), await lateMoneyOnItsWay(db, orderId, payments), beyondForLateMoney(order!));
}

export const listedToReturn = async (db: Database, orderId: string) =>
  (await listOrders(db, { view: "money_to_return", limit: 100 })).orders.some((row) => {
    // An order on the list always says how much.
    if (!((row.moneyToReturn ?? 0) > 0)) throw new Error(`${row.id} is on Money to return with nothing to return`);
    return row.id === orderId;
  });

/** The order's money as stored. */
export async function readEndsOrder(db: Database, orderId: string) {
  return (await db.select({
    status: orders.status, paymentStatus: orders.paymentStatus, total: orders.totalAmountMinor,
    paid: orders.paidAmountMinor, due: orders.balanceDueMinor,
  }).from(orders).where(eq(orders.id, orderId)).get())!;
}

const STAFF = { type: "admin", id: null } as const;
const FINAL_REFUNDS = ["refunded", "failed", "cancelled"];
/**
 * A card held for 1,500 (three items of 500), whose goods come back while it is only held: the order is charged what
 * it owes then, whoever captures and whatever the provider can capture, and a hold nothing is owed on is released.
 * A payment or a hold asked for before the return and landing after it is kept, and the rest is money to return.
 */
export async function assertHeldAfterReturn(world: EndsWorld, provider: EndsProvider): Promise<void> {
  const { db } = world;
  await world.exec("INSERT INTO products (id, name, slug, price_minor) VALUES ('kurta', 'Kurta', 'kurta', 50000)");
  const capture = async (paymentId: string) => {
    const captured = await captureAuthorizedPayment(db, {
      paymentId, actor: { kind: "staff" }, providers: provider.providers, encryptionKey: undefined,
      applyEvent: ({ provider: gateway, event, source }) => claimAndApplyPaymentEventNow({ db, env: ENDS_ENV, ctx: world.ctx, provider: gateway, event, source }),
    });
    await world.settle();
    return captured;
  };
  const payment = async (id: string) => (await db.select().from(orderPayments).where(eq(orderPayments.orderId, id)).all())[0]!;
  const heldAndBack = async (id: string, units: number, held = true) => {
    await seedEndsOrder(db, { id, total: 150_000 });
    await world.exec(`INSERT INTO order_items (id, order_id, product_id, quantity, fulfilled_quantity, fulfillment_type, product_name, inventory_tracked, unit_price_minor, line_subtotal_minor)
        VALUES ('item_${id}', '${id}', 'kurta', 3, 3, 'ship', 'Kurta', 0, 50000, 150000);
      UPDATE orders SET status = 'delivered', fulfillment_status = 'complete' WHERE id = '${id}';`);
    await openEndsSession(db, id, id, 150_000, "full");
    if (held) await providerPays(world, provider, { orderId: id, ref: id, amountMinor: 150_000, kind: "authorized" });
    const { version: expectedOrderVersion } = (await db.select({ version: orders.version }).from(orders).where(eq(orders.id, id)).get())!;
    const { returnId } = await createOrderReturn(db, id, { commandKey: `return-${id}`, expectedOrderVersion, reason: "Size", lines: [{ orderItemId: `item_${id}`, quantity: units }] }, STAFF);
    const asked = await getOrderReturn(db, id, returnId);
    const lineId = asked.lines[0]!.id;
    const { version } = await approveOrderReturn(db, id, returnId, { commandKey: `approve-${id}`, expectedVersion: asked.version, lines: [{ lineId, approvedQuantity: units, rejectedQuantity: 0 }] }, STAFF);
    await receiveOrderReturn(db, id, returnId, { commandKey: `receive-${id}`, expectedVersion: version, lines: [{ lineId, receivedQuantity: units, restockQuantity: 0, damagedQuantity: 0 }] }, STAFF);
    return payment(id);
  };
  const charged = async (id: string) => {
    const { status, amountMinor } = await payment(id);
    const { paid, due, paymentStatus } = await readEndsOrder(db, id);
    return { status, amountMinor, paid, due, paymentStatus, toReturn: await listedToReturn(db, id), refunds: [...provider.refunds.values()].some((refund) => refund.txn === id) };
  };

  // Asked by staff, an app or an assistant: what is owed now, and nothing goes back.
  expect(await capture((await heldAndBack("held_due", 1)).id)).toMatchObject({ outcome: "succeeded", amountMinor: 100_000 });
  expect(provider.captures.get("held_due")).toMatchObject({ amountMinor: 100_000 });
  expect(await charged("held_due")).toEqual({ status: "succeeded", amountMinor: 100_000, paid: 100_000, due: 0, paymentStatus: "paid", toReturn: false, refunds: false });

  // A provider that captures only the whole hold, or staff who captured it there: the order is paid, and the rest is money to return.
  const whole = { status: "succeeded", amountMinor: 150_000, paid: 150_000, due: 0, paymentStatus: "paid", toReturn: true, refunds: false };
  provider.next.capturesWhole = true;
  expect(await capture((await heldAndBack("held_whole", 1)).id)).toMatchObject({ outcome: "succeeded", amountMinor: 150_000 });
  expect(await charged("held_whole")).toEqual(whole);
  await heldAndBack("held_there", 1);
  await providerPays(world, provider, { orderId: "held_there", ref: "held_there", amountMinor: 150_000 });
  expect(await charged("held_there")).toEqual(whole);

  provider.next.capturesWhole = false;

  // Paid, or held, for the amount before the return: never bounced for the buyer to pay again.
  await heldAndBack("paid_after", 1, false);
  await providerPays(world, provider, { orderId: "paid_after", ref: "paid_after", amountMinor: 150_000, paymentType: "full" });
  expect(await charged("paid_after")).toEqual(whole);
  await heldAndBack("held_after", 1, false);
  await providerPays(world, provider, { orderId: "held_after", ref: "held_after", amountMinor: 150_000, kind: "authorized" });
  expect(await capture((await payment("held_after")).id)).toMatchObject({ outcome: "succeeded", amountMinor: 100_000 });

  // Everything back: nothing is charged, whoever asks first, the drain or a capture.
  const drained = await heldAndBack("held_none", 3);
  expect(latePaymentOf(drained.metadata)).toMatchObject({ counts: "no", sending: true });
  await drainEnds(world);
  const asked = await heldAndBack("held_asked", 3);
  expect(await capture(asked.id)).toMatchObject({ outcome: "voided" });
  for (const id of ["held_none", "held_asked"]) {
    expect(provider.captures.has(id), id).toBe(false);
    expect(provider.holds.get(id), id).toMatchObject({ released: true });
    expect(await charged(id), id).toMatchObject({ status: "cancelled", paid: 0, due: 0, toReturn: false });
  }
}

/** What each run of the walk met, so a test can prove it went through the cases it claims. */
export interface EndsSeen { late: number; aside: number; parked: number; asked: number; heldLate: number; released: number; recordedTwice: number; returned: number; returnedWhileOut: number; silent: number; silentLate: number; sweptOwing: number; sweptThenOwing: number; faults: number; faultsAfterAnswer: number }
export const nothingSeen = (): EndsSeen => ({ late: 0, aside: 0, parked: 0, asked: 0, heldLate: 0, released: 0, recordedTwice: 0, returned: 0, returnedWhileOut: 0, silent: 0, silentLate: 0, sweptOwing: 0, sweptThenOwing: 0, faults: 0, faultsAfterAnswer: 0 });

/** Every amount the provider holds of the buyer's is on the order, on its way back, or on a list staff see. */
async function assertPaymentEnds(world: EndsWorld, provider: EndsProvider, orderId: string, step: string, seen?: EndsSeen) {
  const { db } = world;
  const order = await readEndsOrder(db, orderId);
  const rows = await db.select().from(orderPayments).where(eq(orderPayments.orderId, orderId)).all();
  const attempts = await db.select().from(refundAttempts).where(eq(refundAttempts.orderId, orderId)).all();
  const active = attempts.filter((attempt) => !FINAL_REFUNDS.includes(attempt.status));
  const events = await db.select({ status: webhookEvents.status, payload: webhookEvents.payload, result: webhookEvents.result, attempts: webhookEvents.attempts })
    .from(webhookEvents).where(and(eq(webhookEvents.orderId, orderId), isNotNull(webhookEvents.payload))).all();
  const eventsOf = (ref: string) => events.filter((event) => (JSON.parse(event.payload!) as { event: PaymentEvent }).event.providerRef === ref);
  const waits = (ref: string) => [...provider.unanswered.values()].some((event) => event.providerRef === ref) || eventsOf(ref).some((event) => event.status === "retrying" || event.status === "processing");
  const toAsk = await pagesToAsk(db, orderId);
  const listed = await listedToReturn(db, orderId);
  const page = await lateOnThePage(db, orderId);
  const attention = async () => (await listOrders(db, { paymentRecovery: "needs_attention", limit: 100 })).orders.some((row) => row.id === orderId);

  const charges = rows.filter((row) => row.paymentType !== "refund");
  const source = (row: typeof rows[number]) => (JSON.parse(row.metadata ?? "{}") as { sourcePaymentId?: string }).sourcePaymentId;
  const wentBack = (paymentId: string) => rows.filter((row) => row.paymentType === "refund" && row.status === "refunded" && source(row) === paymentId)
    .reduce((sum, row) => sum + row.amountMinor, 0);

  // The order's stored money is its own rows' state, and money set aside is none of it.
  const aside = new Set(charges.filter((row) => latePaymentOf(row.metadata)?.counts === "no").map((row) => row.id));
  const own = charges.filter((row) => row.status === "succeeded" && !aside.has(row.id));
  const receivedMinor = own.reduce((sum, row) => sum + row.amountMinor, 0);
  const returnedMinor = own.reduce((sum, row) => sum + wentBack(row.id), 0);
  const ownIds = new Set(own.map((row) => row.id));
  const notForgivenMinor = rows.filter((row) => row.paymentType === "refund" && row.status === "refunded" && ownIds.has(source(row) ?? ""))
    .reduce((sum, row) => sum + row.notForgivenMinor, 0);
  const state = deriveOrderPaymentState({ totalAmountMinor: order.total, deferred: false, ledger: { receivedMinor, returnedMinor, notForgivenMinor, withdrawnMinor: 0, unsettledGoodsMinor: 0 } });
  expect({ paid: order.paid, due: order.due }, step).toEqual({ paid: state.paidAmountMinor, due: state.balanceDueMinor });
  if (receivedMinor > 0) expect(order.paymentStatus, step).toBe(state.paymentStatus);
  // The reports take off the sale only what of its own money went back: nothing for late money, or for a second payment returned.
  const facts = await db.select({ given: analyticsOrderFacts.givenSum }).from(analyticsOrderFacts).where(eq(analyticsOrderFacts.orderId, orderId)).get();
  if (facts) expect(facts.given, `${step}: what the reports count as given back`).toBe(returnedMinor === 0 || order.due > 0 ? 0 : Math.max(0, order.total - order.paid));
  const closed = ["cancelled", "refunded", "returned"].includes(order.status);
  // An order that owes, owes the rest of its total: nothing late ever pays, forgives or cancels it.
  if (!closed && returnedMinor === 0) expect(order.due, step).toBe(Math.max(0, order.total - order.paid));

  // A refund the provider has, done or on its way, never reads as failed: staff would send the money again.
  for (const [key, refund] of provider.refunds) {
    if (refund.state === "refused") continue;
    expect(attempts.find((attempt) => attempt.providerIdempotencyKey === key)?.status, `${step}: refund ${refund.id} is ${refund.state} at the provider`).not.toBe("failed");
  }

  for (const [ref, capture] of provider.captures) {
    expect(capture.returnedMinor, `${step}: ${ref} never gives back more than it took`).toBeLessThanOrEqual(capture.amountMinor);
    const row = charges.find((charge) => charge.providerRef === ref && charge.status === "succeeded");
    if (!row) {
      // Not recorded yet: its event still waits, the store has yet to ask about its page, or staff see the order needs them.
      expect(waits(ref) || (provider.silent.has(ref) && toAsk.has(ref)) || (eventsOf(ref).length > 0 && await attention()), `${step}: ${ref} is recorded, waiting or before staff`).toBe(true);
      continue;
    }
    expect(row.amountMinor, `${step}: ${ref}`).toBe(capture.amountMinor);
    const recordedHeld = row.amountMinor - wentBack(row.id);
    const actualHeld = capture.amountMinor - capture.returnedMinor;
    const onItsWay = active.some((attempt) => attempt.sourcePaymentId === row.id) || [...provider.turnedBack].some((key) => provider.refunds.get(key)!.txn === ref);
    if (recordedHeld !== actualHeld) expect(onItsWay, `${step}: ${ref} holds ${actualHeld}, recorded ${recordedHeld}`).toBe(true);
    const late = latePaymentOf(row.metadata);
    if (seen && provider.silent.has(ref)) {
      seen.silent += 1;
      if (late) seen.silentLate += 1;
    }
    // One the order counts, whose mark is off, is the order's like any other: what is beyond the total is asked below.
    if (late && recordedHeld > 0 && (late.counts === "no" || late.refund)) {
      expect(active.length > 0 || waits(ref) || listed, `${step}: late ${ref} (${late.reason}) is on its way back or listed`).toBe(true);
      // The page says it goes back by itself only while something still sends it.
      if (page.some((money) => money.paymentId === row.id && !money.asked)) expect(active.length > 0 || waits(ref), `${step}: late ${ref} is said to go back by itself`).toBe(true);
    }
    if (late && seen) {
      seen.late += 1;
      if (late.counts === "no") seen.aside += 1;
      if (late.refund && !late.sending) seen.asked += 1;
      if (eventsOf(ref).some((event) => event.status === "retrying" && event.result?.includes("refund_in_flight"))) seen.parked += 1;
      if (recordedHeld === 0) seen.returned += 1;
      if (eventsOf(ref).length > 1) seen.recordedTwice += 1;
    }
  }
  // A closed order keeps nothing, and an open one no more than its total, unseen.
  const kept = closed ? order.paid : order.paid - order.total;
  if (kept > 0) {
    expect(active.length > 0 || listed || charges.some((row) => row.providerRef && waits(row.providerRef)), `${step}: ${kept} the order should not keep is seen`).toBe(true);
  }
  for (const [ref, hold] of provider.holds) {
    if (hold.released || provider.captures.has(ref)) continue;
    const row = charges.find((charge) => charge.providerRef === ref);
    if (!row) {
      expect(waits(ref) || await attention(), `${step}: hold ${ref} is recorded, waiting or before staff`).toBe(true);
      continue;
    }
    expect(row.status, `${step}: hold ${ref}`).toBe("authorized");
    const late = latePaymentOf(row.metadata);
    if (!late) continue;
    if (seen) seen.heldLate += 1;
    const releasing = (await db.select({ status: paymentSessionAttempts.status }).from(paymentSessionAttempts)
      .where(eq(paymentSessionAttempts.attemptKey, `void:${row.id}`)).all()).some((attempt) => attempt.status === "pending" || attempt.status === "uncertain");
    expect(releasing || waits(ref) || listed || active.length > 0, `${step}: hold ${ref} is being released or listed`).toBe(true);
  }
  // At most one hold is the order's own.
  expect(charges.filter((row) => row.status === "authorized" && !latePaymentOf(row.metadata)).length, step).toBeLessThanOrEqual(1);
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The order's rows, for a failed walk to say what it left behind. */
/** On the shelf before anything is sold; every order asks for three of its own SKU. */
const SHELF = 10;
const UNITS = 3;

/** The order's three units, held for it out of ten of their own SKU. */
export async function seedEndsUnits(world: EndsWorld, orderId: string, unitMinor: number) {
  await world.exec(`
    INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('prod_${orderId}', 'Kurta', 'kurta-${orderId}', ${unitMinor}, 1);
    INSERT INTO product_variants (id, product_id, sku, price_minor, stock, reserved_stock, stock_version, is_default, track_inventory)
      VALUES ('var_${orderId}', 'prod_${orderId}', 'SKU-${orderId}', ${unitMinor}, ${SHELF}, 0, 0, 1, 1);
    INSERT INTO order_items (id, order_id, product_id, variant_id, quantity, fulfilled_quantity, fulfillment_type, product_name, inventory_tracked, unit_price_minor, line_subtotal_minor)
      VALUES ('item_${orderId}', '${orderId}', 'prod_${orderId}', 'var_${orderId}', ${UNITS}, 0, 'ship', 'Kurta', 1, ${unitMinor}, ${UNITS * unitMinor});
    UPDATE orders SET requires_shipping = 1, city_name = 'Dhaka', zone_name = 'North', inventory_pool = 'regular', inventory_action = 'reserved' WHERE id = '${orderId}';
    ${seedOrderReservationSql({ orderId, variantId: `var_${orderId}`, quantity: UNITS })}`);
}

export const sendOneUnit = (db: Database, orderId: string, requestKey: string) =>
  recordOrderFulfilment(db, orderId, { kind: "ship", requestKey, lines: [{ itemId: `item_${orderId}`, quantity: 1 }] }, STAFF);

/** The order's units, and what may have moved them: how much of its own money went back, and how it stands. */
async function readEndsUnits(db: Database, orderId: string) {
  const shelf = (await db.select({ stock: productVariants.stock, held: productVariants.reservedStock }).from(productVariants).where(eq(productVariants.id, `var_${orderId}`)).get())!;
  const item = (await db.select({ sent: orderItems.fulfilledQuantity }).from(orderItems).where(eq(orderItems.id, `item_${orderId}`)).get())!;
  const order = (await db.select({ status: orders.status, paymentStatus: orders.paymentStatus }).from(orders).where(eq(orders.id, orderId)).get())!;
  const rows = await db.select().from(orderPayments).where(eq(orderPayments.orderId, orderId)).all();
  const aside = new Set(rows.filter((row) => isSetAside(row.metadata)).map((row) => row.id));
  // Every refund of the order's own money that was ever made, those the provider turned back later included.
  const refundsMade = rows.filter((row) => row.paymentType === "refund" && (row.status === "refunded" || (row.status === "failed" && row.metadata?.includes('"refundedAt"'))) && !aside.has(JSON.parse(row.metadata!).sourcePaymentId));
  return {
    ...shelf, ...item, ...order, onSale: shelf.stock - shelf.held,
    refundsMade: refundsMade.length, turnedBack: refundsMade.filter((row) => row.status === "failed").length,
  };
}
type EndsUnits = Awaited<ReturnType<typeof readEndsUnits>>;

/**
 * Units leave the shelf only in a parcel, and go back on sale only when the
 * order is cancelled, the last of the money paid for it goes back, or a parcel
 * of it comes back after that: nobody will send those again. An order that has
 * nothing out and all its money back is over, whichever came last. A
 * payment that comes late, and its return, move nothing.
 */
function assertUnitsMoved(before: EndsUnits, after: EndsUnits, step: string) {
  expect(after.stock, `${step}: what is not on the shelf left in a parcel`).toBe(SHELF - after.sent);
  expect(after.held, `${step}: no more is held than is still to be sent`).toBeLessThanOrEqual(UNITS - after.sent);
  if (after.onSale > before.onSale) {
    const cancelled = after.status === "cancelled" && before.status !== "cancelled";
    // A refund made and turned back within one step gave the units back all the same.
    const lastMoneyBack = before.paymentStatus !== "refunded" && after.refundsMade > before.refundsMade
      && (after.paymentStatus === "refunded" || after.turnedBack > before.turnedBack);
    const cameBackPaidOut = before.paymentStatus === "refunded" && after.onSale - before.onSale === before.sent - after.sent;
    expect(cancelled || lastMoneyBack || cameBackPaidOut, `${step}: ${after.onSale - before.onSale} on sale again, the order ${before.status}/${before.paymentStatus} to ${after.status}/${after.paymentStatus}`).toBe(true);
  }
  if (after.sent < before.sent && after.sent === 0 && after.paymentStatus === "refunded") expect(after.status, `${step}: nothing out, the money back`).toBe("cancelled");
  if (after.onSale < before.onSale) expect(after.sent, `${step}: fewer on sale`).toBeGreaterThan(before.sent);
}

async function describeEnds(db: Database, orderId: string) {
  const rows = {
    order: await readEndsOrder(db, orderId),
    payments: await db.select({ ref: orderPayments.providerRef, type: orderPayments.paymentType, status: orderPayments.status, amount: orderPayments.amountMinor, metadata: orderPayments.metadata })
      .from(orderPayments).where(eq(orderPayments.orderId, orderId)).all(),
    refunds: await db.select({ status: refundAttempts.status, amount: refundAttempts.amountMinor, provider: refundAttempts.providerStatus, error: refundAttempts.lastError })
      .from(refundAttempts).where(eq(refundAttempts.orderId, orderId)).all(),
    events: await db.select({ status: webhookEvents.status, attempts: webhookEvents.attempts, result: webhookEvents.result, payload: webhookEvents.payload })
      .from(webhookEvents).where(eq(webhookEvents.orderId, orderId)).all(),
    sessions: await db.select({ key: paymentSessionAttempts.attemptKey, status: paymentSessionAttempts.status, error: paymentSessionAttempts.lastError })
      .from(paymentSessionAttempts).where(eq(paymentSessionAttempts.orderId, orderId)).all(),
  };
  return Object.entries(rows).map(([name, value]) => `${name}: ${(Array.isArray(value) ? value : [value]).map((row) => `\n  ${JSON.stringify(row)}`).join("")}`).join("\n");
}

/** One seeded life of one order. Every refusal the store words (an AppError) is a legal answer; anything else fails the walk. */
async function walkPaymentEnds(world: EndsWorld, seed: number, steps: number, seen: EndsSeen) {
  try {
    await liveOneOrder(world, seed, steps, seen);
  } catch (error) {
    world.faults?.calm();
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${await describeEnds(world.db, `walk_${seed}`)}`, { cause: error });
  }
}

const returnedByProvider = (provider: EndsProvider) => [...provider.captures.values()].reduce((sum, capture) => sum + capture.returnedMinor, 0);

async function liveOneOrder(world: EndsWorld, seed: number, steps: number, seen: EndsSeen) {
  const { db } = world;
  const random = mulberry32(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const id = `walk_${seed}`;
  // Every id a provider gives is its own: the lives share one database.
  const provider = createEndsProvider(id, pick([true, false, false]));
  world.setProviders(provider.providers);
  const shape = pick(["online", "online", "cash", "deposit", "deposit"] as const);
  const total = 100_000 + Math.floor(random() * 10) * 5_000;
  const deposit = shape === "deposit" ? 30_000 : undefined;
  // Half the lives begin with two of the three units sent, and half of those with the money given back and one parcel home
  // again. One in four online ones begins as an unfinished checkout with late money its provider would not send back.
  const begins = pick(["whole", shape === "online" ? "owes a refund" : "whole", "part sent", "came back"] as const);
  const partSent = begins === "part sent" || begins === "came back";
  // Checkout places a cash order at once: only one paid online is ever unfinished.
  await seedEndsOrder(db, {
    id, total, deposit, method: shape === "cash" ? "cod" : FAKE_GATEWAY_ID,
    status: partSent ? "confirmed" : begins === "owes a refund" ? "incomplete" : pick(["pending", shape === "cash" ? "pending" : "incomplete", "confirmed"]),
  });
  await seedEndsUnits(world, id, Math.floor(total / UNITS));
  const parcels: string[] = [];
  if (partSent) for (const parcel of ["first", "second"]) parcels.push((await sendOneUnit(db, id, `parcel-${seed}-${parcel}`)).fulfillmentId);
  const asked: Array<{ ref: string; amountMinor: number; type: "full" | "deposit" | "balance" }> = [];
  let keys = 0;
  let opened = 0;
  let swept = false;
  /** A command staff or the buyer give: refused in the store's own words, or done. */
  const attempt = async (command: () => Promise<unknown>) => {
    try { await command(); } catch (error) { if (!(error instanceof AppError)) throw error; }
  };
  const open = async () => {
    const order = await readEndsOrder(db, id);
    const type = deposit ? (order.paid > 0 ? "balance" : "deposit") : "full";
    const amountMinor = type === "deposit" ? deposit! : type === "balance" ? order.due : order.total;
    if (amountMinor <= 0) return;
    // A new one each time: a session whose write was answered with an error may exist all the same.
    const ref = `ref_${seed}_${opened += 1}`;
    await openEndsSession(db, id, ref, amountMinor, type, random() < 0.5);
    asked.push({ ref, amountMinor, type });
  };
  const deliver = (kind: "confirmed" | "authorized", over: { again?: boolean; part?: boolean } = {}) => {
    const session = pick(asked);
    // A page its provider closed takes no money, and what was paid in silence stays so.
    if (provider.silent.has(session.ref) || (provider.closedPages.has(session.ref) && !provider.captures.has(session.ref))) return Promise.resolve();
    const known = provider.captures.get(session.ref) ?? provider.holds.get(session.ref);
    // A captured session is never held afterwards, and each payment has one amount, however often it is reported.
    if (kind === "authorized" && provider.captures.has(session.ref)) return Promise.resolve();
    if (kind === "confirmed" && provider.holds.get(session.ref)?.released) return Promise.resolve();
    const amountMinor = known?.amountMinor ?? (over.part ? Math.max(1_000, Math.floor(session.amountMinor * random() / 1_000) * 1_000) : session.amountMinor);
    return providerPays(world, provider, {
      orderId: id, ref: session.ref, amountMinor, kind, ...(random() < 0.7 ? { paymentType: session.type } : {}),
      ...(over.again ? { eventId: `evt_again_${seed}_${keys += 1}` } : {}),
    });
  };
  const steady = { refund: ["done", "done", "done", "processing", "refused", "lost_done", "lost_undone"], void: ["done", "done", "refused", "pending", "lost"] } as const;
  const actions: Array<[string, number, () => Promise<unknown>]> = [
    ["open a session", 3, open],
    ["a payment arrives", 5, async () => { if (asked.length) await deliver("confirmed"); }],
    ["it is reported again", 2, async () => { if (asked.length) await deliver("confirmed", { again: true }); }],
    ["two reports at once", 2, async () => {
      if (!asked.length) return;
      // Both end before the next step, whatever became of the first.
      const both = await Promise.allSettled([deliver("confirmed", { again: true }), deliver("confirmed", { again: true })]);
      for (const one of both) if (one.status === "rejected") throw one.reason;
    }],
    ["a part of it arrives", 1, async () => { if (asked.length) await deliver("confirmed", { part: true }); }],
    ["the buyer pays and closes the browser", 3, async () => {
      const open = await pagesToAsk(db, id);
      const pages = asked.filter(({ ref }) => open.has(ref) && !provider.captures.has(ref) && !provider.holds.has(ref) && !provider.closedPages.has(ref));
      if (pages.length === 0) return;
      const paid = pick(pages);
      provider.captures.set(paid.ref, { amountMinor: paid.amountMinor, returnedMinor: 0 });
      provider.silent.add(paid.ref);
    }],
    ["two weeks pass", 2, async () => {
      const before = await readEndsOrder(db, id);
      await pagesEnd(world, id);
      if (before.status === "incomplete" && (await readEndsOrder(db, id)).status === "cancelled") {
        swept = true;
        if (await listedToReturn(db, id)) seen.sweptOwing += 1;
      }
    }],
    ["a hold arrives", 2, async () => { if (asked.length) await deliver("authorized"); }],
    ["staff edit the order", 2, async () => {
      const order = await readEndsOrder(db, id);
      // Only an order nothing was paid for or sent of can be edited.
      if (deposit || order.paymentStatus !== "unpaid" || order.status === "cancelled" || (await readEndsUnits(db, id)).sent > 0) return;
      const next = 100_000 + Math.floor(random() * 10) * 5_000;
      await db.update(orders).set({ totalAmountMinor: next, subtotalAmountMinor: next, balanceDueMinor: next, version: sql`${orders.version} + 1` })
        .where(and(eq(orders.id, id), eq(orders.paymentStatus, "unpaid")));
    }],
    ["staff confirm", 1, () => attempt(() => updateOrderStatus(db, id, "confirmed"))],
    ["a parcel leaves", 2, () => attempt(async () => { parcels.push((await sendOneUnit(db, id, `parcel-${seed}-${keys += 1}`)).fulfillmentId); })],
    ["a parcel is taken back", 1, () => attempt(async () => { if (parcels.length) await voidOrderFulfilment(db, id, pick(parcels)); })],
    ["the buyer refuses a parcel and gets the money back", 3, () => attempt(async () => {
      await processRefund(db, {
        orderId: id, reason: "requested_by_customer", requestKey: `refused-${seed}-${keys += 1}`, manualSettlementConfirmed: true,
      }, ENDS_ENV.CREDENTIAL_ENCRYPTION_KEY, provider.providers);
      if (parcels.length) await voidOrderFulfilment(db, id, pick(parcels));
    })],
    ["staff take it as a cash order", 1, () => attempt(() => processCodAction(db, id, { action: "start" }))],
    ["staff cancel", 1, () => attempt(() => updateOrderStatus(db, id, "cancelled"))],
    ["staff record cash", 1, () => attempt(async () => {
      const order = await readEndsOrder(db, id);
      if (order.due > 0) await recordOrderPayment(db, { orderId: id, amountMinor: order.due, via: "cash", recordedBy: "staff_1", requestKey: `cash-${seed}-${keys += 1}`, allowOpenAttempt: true });
    })],
    ["staff refund", 2, () => attempt(async () => {
      const order = await readEndsOrder(db, id);
      const amountMinor = random() < 0.4 ? undefined : Math.max(1, Math.floor(Math.max(order.paid, 2) * random()));
      await processRefund(db, {
        orderId: id, reason: "requested_by_customer", requestKey: `staff-${seed}-${keys += 1}`, manualSettlementConfirmed: true, ...(amountMinor ? { amountMinor } : {}),
      }, ENDS_ENV.CREDENTIAL_ENCRYPTION_KEY, provider.providers);
    })],
    ["the provider ends its refunds", 1, async () => provider.settleRefunds(random() < 0.7 ? "done" : "refused")],
    ["the provider turns a refund back", 1, async () => {
      const done = [...provider.refunds].filter(([, refund]) => refund.state === "done").map(([key]) => key);
      if (done.length) await turnRefundBack(world, provider, pick(done));
    }],
    ["refunds are reconciled", 2, () => reconcileEnds(world, provider)],
    ["events are drained", 3, () => drainEnds(world)],
    ["the provider sends again what was not taken", 2, () => resendReports(world, provider)],
  ];
  const weight = actions.reduce((sum, [, each]) => sum + each, 0);
  const history: string[] = [];
  await open();
  if (begins === "owes a refund") {
    // Edited since its page opened: the page takes the old total.
    await db.update(orders).set({ totalAmountMinor: total + 5_000, balanceDueMinor: total + 5_000 }).where(eq(orders.id, id));
    provider.next.refund = "refused";
    await deliver("confirmed");
  }
  if (begins === "came back") {
    await deliver("confirmed");
    await actions.find(([name]) => name === "the buyer refuses a parcel and gets the money back")![2]();
    await open();
  }
  const { faults } = world;
  for (let step = 0; step < steps; step += 1) {
    provider.next.refund = pick(steady.refund);
    provider.next.void = pick(steady.void);
    provider.next.asked = pick(["done", "done", "lost"]);
    let at = random() * weight;
    const [name, , run] = actions.find(([, each]) => (at -= each) < 0) ?? actions[0]!;
    // The database fails in every third step or so: from the provider's answer on, or anywhere.
    const breaks = faults ? pick(["never", "never", "never", "answered", "answered", "anywhere"] as const) : "never";
    const fault = { after: Math.floor(random() * (breaks === "anywhere" ? 40 : 14)), answerLost: random() < 0.4, down: random() < 0.4 };
    provider.on.answered = () => { if (breaks === "answered") faults!.arm(fault); };
    const units = await readEndsUnits(db, id);
    const returnedBefore = returnedByProvider(provider);
    if (breaks === "anywhere") faults!.arm(fault);
    history.push(`${name} (${provider.next.refund}, ${provider.next.void}${breaks === "never" ? "" : `, database fails ${breaks} +${fault.after}${fault.answerLost ? " after commit" : ""}${fault.down ? " and stays down" : ""}`})`);
    const where = `seed ${seed} (${shape}), step ${step}: ${history.slice(-8).join(" > ")}`;
    try {
      await run();
      await world.settle();
    } catch (error) {
      // A run the database failed under may end anyhow: only what it left behind counts.
      if (!faults?.hits) throw new Error(`${where}: ${error instanceof Error ? error.stack : String(error)}`, { cause: error });
      await world.settle().catch(() => undefined);
    }
    if (faults) {
      seen.faults += faults.hits;
      if (breaks === "answered") seen.faultsAfterAnswer += faults.hits;
      faults.calm();
    }
    await assertPaymentEnds(world, provider, id, where, seen);
    if (swept && name !== "two weeks pass" && await listedToReturn(db, id)) seen.sweptThenOwing += 1;
    const moved = await readEndsUnits(db, id);
    assertUnitsMoved(units, moved, where);
    if (units.sent > 0 && moved.sent > 0 && units.paymentStatus === "refunded" && returnedByProvider(provider) > returnedBefore) seen.returnedWhileOut += 1;
  }

  // The provider and the database answer everything now, and time passes until nothing is on its way.
  provider.on.answered = () => {};
  provider.next.refund = "done";
  provider.next.void = "done";
  provider.next.asked = "done";
  provider.settleRefunds("done");
  const waiting = async () => ({
    refunds: (await db.select({
      status: refundAttempts.status, error: refundAttempts.lastError, nextProbeAt: refundAttempts.nextProbeAt, providerStatus: refundAttempts.providerStatus, gateway: refundAttempts.gateway,
    }).from(refundAttempts).where(eq(refundAttempts.orderId, id)).all()).filter((row) => !FINAL_REFUNDS.includes(row.status)),
    events: await db.select({ status: webhookEvents.status, attempts: webhookEvents.attempts, result: webhookEvents.result }).from(webhookEvents)
      .where(and(eq(webhookEvents.orderId, id), inArray(webhookEvents.status, ["retrying", "processing"]))).all(),
    reports: [...provider.unanswered.keys(), ...provider.turnedBack],
    pages: [...await pagesToAsk(db, id)],
  });
  for (let round = 1; round <= 60; round += 1) {
    const units = await readEndsUnits(db, id);
    await pagesEnd(world, id);
    await resendReports(world, provider);
    await reconcileEnds(world, provider, 100 * round);
    await drainEnds(world);
    assertUnitsMoved(units, await readEndsUnits(db, id), `seed ${seed} (${shape}), round ${round} of the end`);
    if (Object.values(await waiting()).every((left) => left.length === 0)) break;
  }
  const end = `seed ${seed} (${shape}), the end: ${history.join(" > ")}`;
  expect(await waiting(), end).toEqual({ refunds: [], events: [], reports: [], pages: [] });
  await assertPaymentEnds(world, provider, id, end);
  const charges = await db.select().from(orderPayments).where(and(eq(orderPayments.orderId, id), eq(orderPayments.status, "succeeded"))).all();
  for (const row of charges) {
    const mark = latePaymentOf(row.metadata);
    const capture = provider.captures.get(row.providerRef ?? "");
    // Every late payment went back in full, unless its provider refused and staff were asked, or gave its twin back: it pays for the order then.
    if (!mark || !capture || capture.returnedMinor >= capture.amountMinor) continue;
    const asked = (await lateOnThePage(db, id)).find((money) => money.paymentId === row.id)?.asked;
    if (mark.counts !== "no" && asked === undefined) {
      const order = (await db.select({ status: orders.status, paid: orders.paidAmountMinor, total: orders.totalAmountMinor }).from(orders).where(eq(orders.id, id)).get())!;
      expect(order.status, `${end}: late ${row.providerRef} pays for an order that was not given up`).not.toBe("cancelled");
      expect(order.paid, `${end}: late ${row.providerRef} is what the order costs`).toBeLessThanOrEqual(order.total);
    } else {
      expect({ asked, listed: await listedToReturn(db, id) }, `${end}: late ${row.providerRef}`).toEqual({ asked: true, listed: true });
    }
  }
  for (const [ref, hold] of provider.holds) if (hold.released) seen.released += ref ? 1 : 0;
}

const LIVES_PER_GROUP = 20;

/** The walk's groups of lives, each on a database of its own: one per change, `release` of them in the release tier. */
export const lifeGroups = (release: number): number[] =>
  Array.from({ length: Number(process.env.ENDS_GROUPS ?? (process.env.SCALIUS_TEST_TIER === "release" ? release : 1)) }, (_, group) => group);

/** One group's lives: each runs to its end, and the first failures are told together. */
export async function walkLives(world: EndsWorld, group: number, seen: EndsSeen): Promise<void> {
  const failed: string[] = [];
  for (let seed = group * LIVES_PER_GROUP + 1; seed <= (group + 1) * LIVES_PER_GROUP && failed.length < 4; seed += 1) {
    await walkPaymentEnds(world, seed, 30, seen).catch((error: Error) => { failed.push(error.message); });
  }
  if (failed.length > 0) throw new Error(failed.join("\n\n"));
}

/** The cases the walk claims to cover and has not met. */
export const unmet = (seen: EndsSeen): string[] => Object.entries(seen).filter(([, count]) => count === 0).map(([name]) => name);

/** The walk met every case it claims to cover. */
export function expectEverythingMet(seen: EndsSeen) {
  expect(unmet(seen), `never met, of ${JSON.stringify(seen)}`).toEqual([]);
}
