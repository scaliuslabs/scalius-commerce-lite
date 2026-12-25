// Test-only: how a payment ends, over any database. A provider that keeps
// its own books (`createEndsProvider`), and a seeded random walk over one
// order's life (`walkPaymentEnds`): payments the store asked for arrive in
// time, late, twice, in part, for an edited, cancelled or paid order, or are
// held; staff edit, cancel, take cash and refund meanwhile; the provider
// answers a refund now, later, never or with a refusal. After every step and
// at the end, every amount the provider holds of the buyer's is on the order,
// on its way back, or on a list staff see. Shared by the D1 and PostgreSQL
// tests (the notification sender, the event flush and the app gateways are
// mocked there: `vi.mock` binds to its own test file).
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { expect } from "vitest";
import { AppError } from "@scalius/core/errors";
import { listOrders, updateOrderStatus } from "@scalius/core/modules/orders";
import {
  applyProviderRefundChanges,
  createPaymentProviders,
  deriveOrderPaymentState,
  latePaymentOf,
  processRefund,
  reconcileDueRefundAttempts,
  recordOrderPayment,
  type PaymentEvent,
  type PaymentGateway,
  type PaymentProviders,
} from "@scalius/core/modules/payments";
import { createFakeGateway, FAKE_GATEWAY_ID } from "@scalius/core/testing";
import type { Database } from "@scalius/database/client";
import { orderPayments, orders, paymentPlans, paymentSessionAttempts, refundAttempts, webhookEvents } from "@scalius/database/schema";
import { ProviderError } from "@scalius/shared/plugins/providers/kinds";
import { claimAndApplyPaymentEventNow } from "../routes/payment/payment-events";
import { drainPaymentEvents } from "./payment-events";

export const ENDS_ENV = { CREDENTIAL_ENCRYPTION_KEY: btoa("p".repeat(32)) } as unknown as Env;

type RefundAnswer = "done" | "processing" | "refused" | "lost_done" | "lost_undone";
type VoidAnswer = "done" | "refused" | "pending" | "lost";

/** The provider's own books: what it took, holds and gave back, whatever the store believes. */
export function createEndsProvider() {
  const captures = new Map<string, { amountMinor: number; returnedMinor: number }>();
  const holds = new Map<string, { amountMinor: number; released: boolean }>();
  const refunds = new Map<string, { id: string; txn: string; amountMinor: number; state: "done" | "processing" | "refused" }>();
  const next = { refund: "done" as RefundAnswer, void: "done" as VoidAnswer };
  const calls = { refunds: 0, voids: 0 };
  const settle = (refund: { txn: string; amountMinor: number; state: string }, state: "done" | "refused") => {
    if (refund.state === "done") return;
    refund.state = state;
    if (state === "done") captures.get(refund.txn)!.returnedMinor += refund.amountMinor;
  };
  const fake = createFakeGateway();
  const gateway: PaymentGateway = {
    ...fake.gateway,
    capabilities: ["manualCapture"],
    async refund(input) {
      calls.refunds += 1;
      let refund = refunds.get(input.idempotencyKey);
      if (!refund) {
        if (next.refund === "refused") throw new ProviderError("declined", "Refund refused");
        if (next.refund === "lost_undone") throw new ProviderError("retryable", "timed out", { uncertain: true });
        refund = { id: `re_${refunds.size + 1}`, txn: input.secondaryRef!.replace(/^txn_/, ""), amountMinor: input.amountMinor, state: "processing" };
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
    async capture() { throw new Error("not used"); },
    async void(input) {
      calls.voids += 1;
      const hold = holds.get(input.providerRef);
      if (next.void === "refused") return { status: "declined", reason: "The hold cannot be released" };
      if (next.void === "lost") throw new ProviderError("retryable", "timed out", { uncertain: true });
      if (next.void === "pending") return { status: "pending" };
      if (hold) hold.released = true;
      return { status: "voided" };
    },
  };
  return {
    captures, holds, refunds, next, calls, gateway,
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
  });
  if (order.deposit) {
    await db.insert(paymentPlans).values({
      id: `plan_${order.id}`, orderId: order.id, totalAmountMinor: order.total, depositAmountMinor: order.deposit,
      balanceDueMinor: order.total - order.deposit, status: "pending",
    });
  }
}

/** The store opened a payment with the provider for the order: what makes its money the store's own to answer for. */
export async function openEndsSession(db: Database, orderId: string, ref: string, amountMinor: number, paymentType: "full" | "deposit" | "balance") {
  await db.insert(paymentSessionAttempts).values({
    id: `psa_${orderId}_${ref}`, attemptKey: `session:${orderId}:${ref}`, orderId, gateway: FAKE_GATEWAY_ID, paymentType, amountMinor, currency: "BDT",
    requestHash: "hash", status: "created", providerSessionId: ref, providerStartedAt: sql`unixepoch()`,
  });
}

/** The provider reports a payment: its books first, then its event through the store's one intake. */
export async function providerPays(world: EndsWorld, provider: EndsProvider, input: {
  orderId: string; ref: string; amountMinor: number; paymentType?: "full" | "deposit" | "balance"; eventId?: string; kind?: "confirmed" | "authorized"; heldUntil?: string;
}) {
  const { orderId, ref, amountMinor, kind = "confirmed" } = input;
  if (kind === "confirmed" && !provider.captures.has(ref)) provider.captures.set(ref, { amountMinor, returnedMinor: 0 });
  if (kind === "authorized" && !provider.holds.has(ref)) provider.holds.set(ref, { amountMinor, released: false });
  const event: PaymentEvent = {
    kind, eventType: `payment.${kind}`, eventId: input.eventId ?? `evt_${kind}_${ref}`, orderId, providerRef: ref, secondaryRef: `txn_${ref}`,
    amountMinor, currency: "BDT", ...(input.paymentType ? { paymentType: input.paymentType } : {}), ...(input.heldUntil ? { heldUntil: input.heldUntil } : {}),
  };
  const outcome = await claimAndApplyPaymentEventNow({ db: world.db, env: ENDS_ENV, ctx: world.ctx, provider: FAKE_GATEWAY_ID, event, source: "webhook" });
  await world.settle();
  return outcome;
}

/** Every waiting event is due and drained once, whatever it waited for. */
export async function drainEnds(world: EndsWorld) {
  await world.db.update(webhookEvents).set({ nextAttemptAt: sql`unixepoch() - 1` }).where(eq(webhookEvents.status, "retrying"));
  await drainPaymentEvents(world.db, ENDS_ENV, world.ctx);
  await world.settle();
}

/** The refund reconciliation, `hours` from now (a lease or a wait has passed by then). */
export async function reconcileEnds(world: EndsWorld, provider: EndsProvider, hours = 1) {
  await reconcileDueRefundAttempts(world.db, { nowSeconds: Math.floor(Date.now() / 1000) + hours * 3600, providers: provider.providers, limit: 50 });
}

/** A refund the provider completed fails after all (the buyer's bank returned it), and it says so. */
export async function turnRefundBack(world: EndsWorld, provider: EndsProvider, key: string) {
  const refund = provider.refunds.get(key)!;
  refund.state = "refused";
  provider.captures.get(refund.txn)!.returnedMinor -= refund.amountMinor;
  const sourceRef = `txn_${refund.txn}`;
  await applyProviderRefundChanges(world.db, { provider: FAKE_GATEWAY_ID, secondaryRef: sourceRef }, {
    providers: provider.providers,
    listed: [{ id: refund.id, succeeded: false, status: "failed", sourceRef, amountMinor: refund.amountMinor, currency: "BDT" }],
  });
}

export const listedToReturn = async (db: Database, orderId: string) =>
  (await listOrders(db, { view: "money_to_return", limit: 100 })).orders.some((row) => row.id === orderId);

/** The order's money as stored. */
export async function readEndsOrder(db: Database, orderId: string) {
  return (await db.select({
    status: orders.status, paymentStatus: orders.paymentStatus, total: orders.totalAmountMinor,
    paid: orders.paidAmountMinor, due: orders.balanceDueMinor,
  }).from(orders).where(eq(orders.id, orderId)).get())!;
}

const FINAL_REFUNDS = ["refunded", "failed", "cancelled"];
/** What each run of the walk met, so a test can prove it went through the cases it claims. */
export interface EndsSeen { late: number; aside: number; parked: number; asked: number; heldLate: number; released: number; recordedTwice: number; returned: number }
export const nothingSeen = (): EndsSeen => ({ late: 0, aside: 0, parked: 0, asked: 0, heldLate: 0, released: 0, recordedTwice: 0, returned: 0 });

/** Every amount the provider holds of the buyer's is on the order, on its way back, or on a list staff see. */
export async function assertPaymentEnds(world: EndsWorld, provider: EndsProvider, orderId: string, step: string, seen?: EndsSeen) {
  const { db } = world;
  const order = await readEndsOrder(db, orderId);
  const rows = await db.select().from(orderPayments).where(eq(orderPayments.orderId, orderId)).all();
  const active = (await db.select().from(refundAttempts).where(eq(refundAttempts.orderId, orderId)).all()).filter((attempt) => !FINAL_REFUNDS.includes(attempt.status));
  const events = await db.select({ status: webhookEvents.status, payload: webhookEvents.payload, result: webhookEvents.result, attempts: webhookEvents.attempts })
    .from(webhookEvents).where(and(eq(webhookEvents.orderId, orderId), isNotNull(webhookEvents.payload))).all();
  const eventsOf = (ref: string) => events.filter((event) => (JSON.parse(event.payload!) as { event: PaymentEvent }).event.providerRef === ref);
  const waits = (ref: string) => eventsOf(ref).some((event) => event.status === "retrying" || event.status === "processing");
  const listed = await listedToReturn(db, orderId);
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
  const state = deriveOrderPaymentState({ totalAmountMinor: order.total, ledger: { receivedMinor, returnedMinor, notForgivenMinor, withdrawnMinor: 0 } });
  expect({ paid: order.paid, due: order.due }, step).toEqual({ paid: state.paidAmountMinor, due: state.balanceDueMinor });
  if (receivedMinor > 0) expect(order.paymentStatus, step).toBe(state.paymentStatus);
  const closed = ["cancelled", "refunded", "returned"].includes(order.status);
  // An order that owes, owes the rest of its total: nothing late ever pays, forgives or cancels it.
  if (!closed && returnedMinor === 0) expect(order.due, step).toBe(Math.max(0, order.total - order.paid));

  for (const [ref, capture] of provider.captures) {
    expect(capture.returnedMinor, `${step}: ${ref} never gives back more than it took`).toBeLessThanOrEqual(capture.amountMinor);
    const row = charges.find((charge) => charge.providerRef === ref && charge.status === "succeeded");
    if (!row) {
      // Not recorded yet: its event still waits, or staff see the order needs them.
      expect(waits(ref) || (eventsOf(ref).length > 0 && await attention()), `${step}: ${ref} is recorded, waiting or before staff`).toBe(true);
      continue;
    }
    expect(row.amountMinor, `${step}: ${ref}`).toBe(capture.amountMinor);
    const recordedHeld = row.amountMinor - wentBack(row.id);
    const actualHeld = capture.amountMinor - capture.returnedMinor;
    const onItsWay = active.some((attempt) => attempt.sourcePaymentId === row.id);
    if (recordedHeld !== actualHeld) expect(onItsWay, `${step}: ${ref} holds ${actualHeld}, recorded ${recordedHeld}`).toBe(true);
    const late = latePaymentOf(row.metadata);
    if (late && recordedHeld > 0) {
      expect(active.length > 0 || waits(ref) || listed, `${step}: late ${ref} (${late.reason}) is on its way back or listed`).toBe(true);
    }
    if (late && seen) {
      seen.late += 1;
      if (late.counts === "no") seen.aside += 1;
      if (late.asked) seen.asked += 1;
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

/** One seeded life of one order. Every refusal the store words (an AppError) is a legal answer; anything else fails the walk. */
export async function walkPaymentEnds(world: EndsWorld, seed: number, steps: number, seen: EndsSeen) {
  const { db } = world;
  const random = mulberry32(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const provider = createEndsProvider();
  world.setProviders(provider.providers);
  const id = `walk_${seed}`;
  const shape = pick(["online", "online", "cash", "deposit", "deposit"] as const);
  const total = 100_000 + Math.floor(random() * 10) * 5_000;
  const deposit = shape === "deposit" ? 30_000 : undefined;
  await seedEndsOrder(db, { id, total, deposit, method: shape === "cash" ? "cod" : FAKE_GATEWAY_ID, status: pick(["pending", "incomplete", "confirmed"]) });
  const asked: Array<{ ref: string; amountMinor: number; type: "full" | "deposit" | "balance" }> = [];
  let keys = 0;
  /** A command staff or the buyer give: refused in the store's own words, or done. */
  const attempt = async (command: () => Promise<unknown>) => {
    try { await command(); } catch (error) { if (!(error instanceof AppError)) throw error; }
  };
  const open = async () => {
    const order = await readEndsOrder(db, id);
    const type = deposit ? (order.paid > 0 ? "balance" : "deposit") : "full";
    const amountMinor = type === "deposit" ? deposit! : type === "balance" ? order.due : order.total;
    if (amountMinor <= 0) return;
    const ref = `ref_${seed}_${asked.length}`;
    await openEndsSession(db, id, ref, amountMinor, type);
    asked.push({ ref, amountMinor, type });
  };
  const deliver = (kind: "confirmed" | "authorized", over: { again?: boolean; part?: boolean } = {}) => {
    const session = pick(asked);
    const known = provider.captures.get(session.ref) ?? provider.holds.get(session.ref);
    // A captured session is never held afterwards, and each payment has one amount, however often it is reported.
    if (kind === "authorized" && provider.captures.has(session.ref)) return Promise.resolve();
    if (kind === "confirmed" && provider.holds.get(session.ref)?.released) return Promise.resolve();
    const amountMinor = known?.amountMinor ?? (over.part ? Math.max(1_000, Math.floor(session.amountMinor * random() / 1_000) * 1_000) : session.amountMinor);
    return providerPays(world, provider, {
      orderId: id, ref: session.ref, amountMinor, kind, ...(random() < 0.7 ? { paymentType: session.type } : {}),
      ...(over.again ? { eventId: `evt_again_${keys += 1}` } : {}),
    });
  };
  const steady = { refund: ["done", "done", "done", "processing", "refused", "lost_done", "lost_undone"], void: ["done", "done", "refused", "pending", "lost"] } as const;
  const actions: Array<[string, number, () => Promise<unknown>]> = [
    ["open a session", 3, open],
    ["a payment arrives", 5, async () => { if (asked.length) await deliver("confirmed"); }],
    ["it is reported again", 2, async () => { if (asked.length) await deliver("confirmed", { again: true }); }],
    ["two reports at once", 2, async () => { if (asked.length) await Promise.all([deliver("confirmed", { again: true }), deliver("confirmed", { again: true })]); }],
    ["a part of it arrives", 1, async () => { if (asked.length) await deliver("confirmed", { part: true }); }],
    ["a hold arrives", 2, async () => { if (asked.length) await deliver("authorized"); }],
    ["staff edit the order", 2, async () => {
      const order = await readEndsOrder(db, id);
      if (deposit || order.paid > 0 || order.status === "cancelled") return;
      const next = 100_000 + Math.floor(random() * 10) * 5_000;
      await db.update(orders).set({ totalAmountMinor: next, subtotalAmountMinor: next, balanceDueMinor: next, version: sql`${orders.version} + 1` })
        .where(and(eq(orders.id, id), eq(orders.paidAmountMinor, 0)));
    }],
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
  ];
  const weight = actions.reduce((sum, [, each]) => sum + each, 0);
  const history: string[] = [];
  await open();
  for (let step = 0; step < steps; step += 1) {
    provider.next.refund = pick(steady.refund);
    provider.next.void = pick(steady.void);
    let at = random() * weight;
    const [name, , run] = actions.find(([, each]) => (at -= each) < 0) ?? actions[0]!;
    history.push(`${name} (${provider.next.refund}, ${provider.next.void})`);
    const where = `seed ${seed} (${shape}), step ${step}: ${history.slice(-8).join(" > ")}`;
    await run().catch((error: unknown) => { throw new Error(`${where}: ${error instanceof Error ? error.stack : String(error)}`); });
    await world.settle();
    await assertPaymentEnds(world, provider, id, where, seen);
  }

  // The provider answers everything now, and time passes: nothing stays on its way.
  provider.next.refund = "done";
  provider.next.void = "done";
  provider.settleRefunds("done");
  for (let round = 0; round < 8; round += 1) {
    await reconcileEnds(world, provider, 100 * (round + 1));
    await drainEnds(world);
  }
  const end = `seed ${seed} (${shape}), the end: ${history.join(" > ")}`;
  await assertPaymentEnds(world, provider, id, end);
  const open_ = (await db.select({ status: refundAttempts.status, error: refundAttempts.lastError, probe: refundAttempts.nextProbeAt, providerStatus: refundAttempts.providerStatus }).from(refundAttempts).where(eq(refundAttempts.orderId, id)).all()).filter((row) => !FINAL_REFUNDS.includes(row.status));
  expect(open_, end).toEqual([]);
  expect((await db.select({ status: webhookEvents.status, result: webhookEvents.result }).from(webhookEvents)
    .where(and(eq(webhookEvents.orderId, id), inArray(webhookEvents.status, ["retrying", "processing"]))).all()), end).toEqual([]);
  const charges = await db.select().from(orderPayments).where(and(eq(orderPayments.orderId, id), eq(orderPayments.status, "succeeded"))).all();
  for (const row of charges) {
    const mark = latePaymentOf(row.metadata);
    const capture = provider.captures.get(row.providerRef ?? "");
    // Every late payment went back in full, unless its provider refused and staff were asked.
    if (mark && capture && capture.returnedMinor < capture.amountMinor) {
      expect({ asked: mark.asked === true, listed: await listedToReturn(db, id) }, `${end}: late ${row.providerRef}`).toEqual({ asked: true, listed: true });
    }
  }
  for (const [ref, hold] of provider.holds) if (hold.released) seen.released += ref ? 1 : 0;
}
