// GA4 and TikTok server deliveries (audit spec §3.10), one durable row per
// destination and dedup key:
//
//   checkout commit ─▶ purchase rows (pending) ──claim──▶ processing ──▶ sent
//   refund confirmed ─▶ GA4 refund row (trigger,           │         ├──▶ failed (backoff, retried)
//                       only after its purchase was sent)  │         ├──▶ skipped (consent, ineligible, off)
//                                                          │         └──▶ pending (settings refused: held-purchases.ts)
//
// The row is the idempotency key: a purchase is sent at most once per
// `transaction_id`, a refund once per refund payment. The cron's tracking
// sweep retries due rows; the commit and the payment confirmation send at
// once. A delivery stores which match signals it carried, never their values.

import type { Database } from "@scalius/database/client";
import { metaCapiPurchaseOutbox, orderItems, orderPayments, orders, orderTrackingSignals, trackingDeliveries } from "@scalius/database/schema";
import { and, asc, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";

type SQLiteBatchItem = BatchItem<"sqlite">;
import type { ConsentState } from "@scalius/shared/tracking-consent";
import { setAsideRowSql } from "../../modules/payments";
import { selectSettingsDocuments } from "../../settings-store";
import { createMetaPurchaseEventId, isOrderEligibleForMetaPurchase, releaseHeldMetaPurchases } from "../meta/purchase-outbox";
import {
  buildGa4PurchasePayload,
  buildGa4RefundPayload,
  ga4MatchSignals,
  sendGa4Payload,
  type Ga4Identity,
} from "../ga4/measurement-protocol";
import {
  buildTikTokPurchaseEvent,
  sendTikTokPayload,
  tiktokMatchSignals,
  tiktokUser,
} from "../tiktok/events-api";
import {
  ga4MeasurementDocument,
  tiktokEventsDocument,
} from "./settings";
import { AD_PURCHASE_MAX_AGE_SECONDS, heldForSettings, heldPurchaseError, type AdDestination } from "./held-purchases";
import { expiredTrackingSignalsDelete, orderConsent, TRACKING_SIGNALS_RETENTION_SECONDS, type OrderTrackingSignalsRow } from "./signals";
import { leasedQueue } from "../../utils/leased-queue";

export type TrackingDestination = "ga4" | "tiktok";
export type TrackingDeliveryStatus = "pending" | "processing" | "sent" | "failed" | "skipped";

const MAX_FLUSH_LIMIT = 25;

/** GA4 and TikTok deliveries on the queue kernel (utils/leased-queue.ts); `skipped` is both given up and not sendable. */
export const TRACKING_QUEUE = leasedQueue(trackingDeliveries, {
  name: "tracking delivery",
  states: { waiting: "pending", running: "processing", retrying: "failed", done: "sent", givenUp: "skipped" },
  base: "trk",
  leaseSeconds: 5 * 60,
  /** About 8 hours of backoff. */
  maxAttempts: 12,
  backoff: [60, 120, 240, 480, 960, 1_920, 3_600],
  doneAt: "sentAt",
  errorLength: 300,
  capReason: "attempt_limit",
  // A purchase waiting for its hosted payment or the store's settings is held as not yet started.
  holds: true,
  requeues: true,
});

/** Makes the deliveries that wait for a destination's settings (or the one `only` names) due, oldest first; the settings save runs it in its batch. */
export function releaseHeldTrackingDeliveries(db: Database, destination: TrackingDestination, only?: string): SQLiteBatchItem {
  const which = and(only ? eq(trackingDeliveries.id, only) : undefined, heldForSettings(trackingDeliveries), eq(trackingDeliveries.destination, destination));
  return TRACKING_QUEUE.requeue(db, which, { nextAttemptAt: sql`${trackingDeliveries.createdAt}` }) as SQLiteBatchItem;
}

/** Per platform, one purchase that waits for the store's settings. */
function heldPurchases(db: Database): SQLiteBatchItem {
  return db.select({ destination: sql<AdDestination>`'meta'`.as("destination"), id: sql<string | null>`min(${metaCapiPurchaseOutbox.id})`.as("id") })
    .from(metaCapiPurchaseOutbox).where(heldForSettings(metaCapiPurchaseOutbox))
    .unionAll(db.select({ destination: sql<AdDestination>`${trackingDeliveries.destination}`.as("destination"), id: sql<string | null>`min(${trackingDeliveries.id})`.as("id") })
      .from(trackingDeliveries).where(heldForSettings(trackingDeliveries)).groupBy(trackingDeliveries.destination)) as unknown as SQLiteBatchItem;
}
/** Sent and skipped rows are kept this long for tracking_health and refund matching. */
export const TRACKING_DELIVERY_RETENTION_SECONDS = 90 * 24 * 60 * 60;
export const CONSENT_DENIED = "consent_denied";
export const AWAITING_PAYMENT = "awaiting_payment";

type DeliveryRow = typeof trackingDeliveries.$inferSelect;
/** The columns an attempt's reads need, fixed for a delivery's life: read with its id, they let the claim and the reads share one round trip. */
type DeliveryRef = Pick<DeliveryRow, "id" | "orderId" | "destination" | "eventName" | "paymentId">;
const deliveryRefColumns = {
  id: trackingDeliveries.id,
  orderId: trackingDeliveries.orderId,
  destination: trackingDeliveries.destination,
  eventName: trackingDeliveries.eventName,
  paymentId: trackingDeliveries.paymentId,
};

export interface TrackingRuntime {
  storefrontUrl?: string | null;
  encryptionKey?: string;
  fetcher?: typeof fetch;
  nowSeconds?: () => number;
}

export interface TrackingFlushResult {
  scanned: number;
  sent: number;
  failed: number;
  skipped: number;
  deferred: number;
  busy: number;
}

type Outcome = "sent" | "failed" | "skipped" | "deferred" | "busy";

/** Due rows, oldest first, through the due and claim indexes (bounded walks). */
function dueDeliveries(db: Database, limit: number) {
  return db
    .select(deliveryRefColumns)
    .from(trackingDeliveries)
    .where(or(...TRACKING_QUEUE.dueBranches()))
    .orderBy(asc(trackingDeliveries.nextAttemptAt))
    .limit(Math.max(1, Math.min(limit, MAX_FLUSH_LIMIT)));
}

async function processRows(db: Database, rows: readonly DeliveryRef[], runtime: TrackingRuntime): Promise<TrackingFlushResult> {
  const result: TrackingFlushResult = { scanned: rows.length, sent: 0, failed: 0, skipped: 0, deferred: 0, busy: 0 };
  const taking = new Set<TrackingDestination>();
  for (const row of rows) {
    const outcome = await processTrackingDelivery(db, row, runtime);
    result[outcome] += 1;
    if (outcome === "sent") taking.add(row.destination as TrackingDestination);
  }
  // The platform took a retried delivery: those that waited for its settings go next.
  for (const destination of taking) await db.batch([releaseHeldTrackingDeliveries(db, destination)]);
  return result;
}

export async function flushTrackingDeliveries(db: Database, runtime: TrackingRuntime & { limit?: number }): Promise<TrackingFlushResult> {
  return processRows(db, await dueDeliveries(db, runtime.limit ?? 10).all(), runtime);
}

/**
 * The cron's tracking pass in one round trip when idle: the due deliveries,
 * the snapshots past their 8 days and the finished deliveries past 90, then
 * the sends.
 */
export async function runTrackingSweep(
  db: Database,
  runtime: TrackingRuntime & { limit: number; purgeLimit: number; purgeAt?: number },
): Promise<TrackingSweepResult> {
  const plan = planTrackingSweep(db, runtime);
  return plan.finish(await db.batch(plan.statements as [SQLiteBatchItem, ...SQLiteBatchItem[]]));
}

export type TrackingSweepResult = TrackingFlushResult & {
  signalsPurged: number;
  deliveriesPurged: number;
  /** The platforms whose purchases wait for the store's settings (read with the hourly purges). */
  waitingForSettings: AdDestination[];
};

/**
 * The sweep's statements, to batch with another job's read (the Meta
 * outbox's due rows), and what to do with their results.
 */
export function planTrackingSweep(
  db: Database,
  runtime: TrackingRuntime & { limit: number; purgeLimit: number; purgeAt?: number; purge?: boolean },
): { statements: SQLiteBatchItem[]; finish(results: readonly unknown[] | undefined): Promise<TrackingSweepResult> } {
  const purge = { limit: runtime.purgeLimit, nowSeconds: runtime.purgeAt };
  return {
    statements: [
      dueDeliveries(db, runtime.limit) as unknown as SQLiteBatchItem,
      // The purges run once an hour (`purge`); retention is days, not minutes.
      ...(runtime.purge === false ? [] : [
        expiredTrackingSignalsDelete(db, purge) as unknown as SQLiteBatchItem,
        finishedTrackingDeliveriesDelete(db, purge) as unknown as SQLiteBatchItem,
        heldPurchases(db),
      ]),
    ],
    async finish(results) {
      const [due, signals, finished, held] = (results ?? []) as [DeliveryRef[]?, unknown[]?, unknown[]?, Array<{ destination: AdDestination; id: string | null }>?];
      const flushed = await processRows(db, due ?? [], runtime);
      const waiting = (held ?? []).filter((row) => row.id !== null);
      // One of each is tried in the next run (see held-purchases.ts).
      for (const { destination, id } of waiting) {
        await db.batch([destination === "meta" ? releaseHeldMetaPurchases(db, id!) : releaseHeldTrackingDeliveries(db, destination, id!)]);
      }
      return {
        ...flushed,
        signalsPurged: signals?.length ?? 0,
        deliveriesPurged: finished?.length ?? 0,
        waitingForSettings: waiting.map((row) => row.destination),
      };
    },
  };
}

/**
 * Sends an order's open deliveries now: after its commit, and when its hosted
 * payment is confirmed (a row waiting for payment is made due first).
 */
export async function processTrackingDeliveriesForOrder(
  db: Database,
  orderId: string,
  runtime: TrackingRuntime & { paymentConfirmed?: boolean },
): Promise<Outcome[]> {
  if (runtime.paymentConfirmed) await db
    .update(trackingDeliveries)
    .set({ nextAttemptAt: sql`unixepoch() - 1`, updatedAt: sql`unixepoch()` })
    .where(and(eq(trackingDeliveries.orderId, orderId), eq(trackingDeliveries.status, TRACKING_QUEUE.states.waiting)));
  const rows = await db
    .select(deliveryRefColumns)
    .from(trackingDeliveries)
    .where(and(eq(trackingDeliveries.orderId, orderId), inArray(trackingDeliveries.status, TRACKING_QUEUE.statuses("waiting", "retrying"))))
    .all();
  const outcomes: Outcome[] = [];
  for (const row of rows) outcomes.push(await processTrackingDelivery(db, row, runtime));
  return outcomes;
}

/**
 * Claims one delivery and attempts it. Given the delivery's ref (its id and
 * the columns its reads need), the claim and the attempt's reads go in one
 * round trip (the reads are wasted only when another worker holds it);
 * given an id alone, the claim comes first.
 */
export async function processTrackingDelivery(db: Database, delivery: string | DeliveryRef, runtime: TrackingRuntime): Promise<Outcome> {
  const deliveryId = typeof delivery === "string" ? delivery : delivery.id;
  // One delivery at a time: its runner dies only with it.
  const claim = TRACKING_QUEUE.claim(db, eq(trackingDeliveries.id, deliveryId), { alone: true }).returning();
  let claimed: DeliveryRow[];
  let facts: FactRows | undefined;
  if (typeof delivery === "string") {
    claimed = await claim;
  } else {
    const [order, lines, signals, settings, refund] = factReads(db, delivery);
    const [claimRows, ...reads] = await db.batch([claim, order, lines, signals, settings, refund]);
    claimed = claimRows;
    facts = reads as unknown as FactRows;
  }
  const row = claimed[0];
  if (!row) return "busy";
  // Its runner died alone at every attempt: the claim gave it up.
  if (row.status !== TRACKING_QUEUE.states.running) return "skipped";
  const claimId = row.claimId!;

  try {
    const attempt = await attemptDelivery(db, row, runtime, facts);
    await settle(db, row, claimId, attempt);
    return attempt.outcome;
  } catch (error) {
    await settle(db, row, claimId, { outcome: "failed", error: error instanceof Error ? error.message : String(error) });
    return "failed";
  }
}

type Attempt =
  | { outcome: "sent"; matchSignals: string[] }
  | { outcome: "skipped"; error: string }
  | { outcome: "deferred"; error: string; delaySeconds: number }
  | { outcome: "failed"; error: string };

async function settle(db: Database, row: DeliveryRow, claimId: string, attempt: Attempt): Promise<void> {
  const ofRow = eq(trackingDeliveries.id, row.id);
  const held = TRACKING_QUEUE.heldBy(claimId);
  if (attempt.outcome === "sent") {
    await TRACKING_QUEUE.finish(db, ofRow, held, { matchSignals: attempt.matchSignals.join(",") });
  } else if (attempt.outcome === "skipped") {
    await TRACKING_QUEUE.giveUp(db, ofRow, held, attempt.error);
  } else if (attempt.outcome === "deferred") {
    await TRACKING_QUEUE.release(db, ofRow, held, attempt.error, { delaySeconds: attempt.delaySeconds, waiting: true });
  } else {
    await TRACKING_QUEUE.fail(db, ofRow, held, row.attempts, attempt.error).statement;
  }
}

/** An attempt's reads: the order, its lines, its snapshot, the settings and the refund. */
function factReads(db: Database, ref: DeliveryRef) {
  return [
    db.select().from(orders).where(eq(orders.id, ref.orderId)).limit(1),
    db.select().from(orderItems).where(eq(orderItems.orderId, ref.orderId)),
    db.select().from(orderTrackingSignals).where(eq(orderTrackingSignals.orderId, ref.orderId)).limit(1),
    selectSettingsDocuments(db, [ref.destination === "ga4" ? ga4MeasurementDocument : tiktokEventsDocument]),
    db.select({
      amountMinor: orderPayments.amountMinor, status: orderPayments.status, paymentType: orderPayments.paymentType,
      setAside: sql<number>`CASE WHEN ${setAsideRowSql()} THEN 1 ELSE 0 END`.mapWith(Number),
    })
      .from(orderPayments).where(eq(orderPayments.id, ref.paymentId ?? "")).limit(1),
  ] as const;
}

function readFacts(db: Database, ref: DeliveryRef) {
  const [order, lines, signals, settings, refund] = factReads(db, ref);
  return db.batch([order, lines, signals, settings, refund]);
}
type FactRows = Awaited<ReturnType<typeof readFacts>>;

async function attemptDelivery(db: Database, row: DeliveryRow, runtime: TrackingRuntime, preloaded?: FactRows): Promise<Attempt> {
  const now = runtime.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
  // One round trip (none when the claim brought them): the order, its lines, its snapshot, the settings and the refund.
  const [orderRows, lineRows, signalRows, settingRows, refundRows] = preloaded ?? await readFacts(db, row);
  const order = orderRows[0];
  const lines = lineRows;
  const signals = signalRows[0];
  const refund = row.eventName === "refund" ? refundRows[0] : undefined;
  if (!order || order.deletedAt) return { outcome: "skipped", error: "order_missing: the order no longer exists." };

  const committedAt = signals?.createdAt ?? Math.floor(order.createdAt.getTime() / 1000);
  if (row.eventName === "purchase") {
    if (order.status === "incomplete" && now - committedAt < TRACKING_SIGNALS_RETENTION_SECONDS) {
      return { outcome: "deferred", error: `${AWAITING_PAYMENT}: the hosted payment is not confirmed yet.`, delaySeconds: 60 * 60 };
    }
    // Past the snapshot's 8 days a purchase is history, not an ad signal.
    if (now - committedAt > TRACKING_SIGNALS_RETENTION_SECONDS) {
      return { outcome: "skipped", error: "event_too_old: the purchase is older than 8 days." };
    }
    if (!isOrderEligibleForMetaPurchase(order)) {
      return { outcome: "skipped", error: `not_eligible: order is ${order.status}/${order.paymentStatus}.` };
    }
    if (lines.length === 0) return { outcome: "skipped", error: "not_eligible: the order has no lines." };
  } else if (!refund || refund.paymentType !== "refund" || refund.status !== "refunded" || refund.amountMinor <= 0) {
    return { outcome: "skipped", error: "not_eligible: the refund is not confirmed." };
  } else if (refund.setAside === 1) {
    return { outcome: "skipped", error: "not_eligible: the money was never part of the purchase." };
  }

  /** Waits for the settings to be saved, until the platform would no longer take the event. */
  const heldUntilSaved = (reason: string): Attempt => {
    const since = row.eventName === "purchase" ? committedAt : row.createdAt;
    const delaySeconds = since + AD_PURCHASE_MAX_AGE_SECONDS[row.destination as TrackingDestination] - now;
    return delaySeconds > 0 ? { outcome: "deferred", error: heldPurchaseError(reason), delaySeconds } : { outcome: "skipped", error: reason };
  };

  // A purchase without a snapshot is no sale of the storefront: nobody asked its buyer.
  const consent = signals ? orderConsent(signals) : null;
  if (row.eventName === "purchase" && !consent) return { outcome: "skipped", error: "not_a_store_visit: the order was not placed on the storefront." };
  const facts = {
    id: order.id,
    customerId: order.customerId,
    currencyCode: order.currencyCode,
    currencyDecimalPlaces: order.currencyDecimalPlaces,
    totalAmountMinor: order.totalAmountMinor,
    taxAmountMinor: order.taxAmountMinor,
    shippingAmountMinor: order.shippingAmountMinor,
    pricesIncludeTax: order.pricesIncludeTax,
    committedAt,
  };

  if (row.destination === "ga4") {
    // A refund is queued only after its purchase was sent under analytics
    // consent (the trigger), and it can come after the snapshot is purged:
    // it follows the purchase, and without the snapshot grants Google Ads nothing.
    if (row.eventName === "purchase" && !consent?.analytics) return { outcome: "skipped", error: `${CONSENT_DENIED}: the buyer did not grant analytics consent.` };
    const read = await ga4MeasurementDocument.fromRows(settingRows, { encryptionKey: runtime.encryptionKey });
    const settings = read.value;
    if (!settings.isEnabled) return { outcome: "skipped", error: "not_configured: GA4 Measurement Protocol is off." };
    if (!settings.measurementId || !settings.apiSecret) {
      return heldUntilSaved("The saved GA4 measurement ID or API secret is missing or cannot be read.");
    }
    const identity = ga4Identity(signals, consent);
    const payload = row.eventName === "purchase"
      ? await buildGa4PurchasePayload(facts, lines, identity, now)
      : await buildGa4RefundPayload(facts, lines, refund!.amountMinor, identity, now);
    const sent = await sendGa4Payload(payload, settings, runtime.fetcher);
    if (sent.setup) return heldUntilSaved(`Google Analytics refused the saved settings (${sent.error}).`);
    if (sent.ok) return { outcome: "sent", matchSignals: ga4MatchSignals(identity, order.customerId) };
    return sent.retryable ? { outcome: "failed", error: sent.error ?? "GA4 send failed." } : { outcome: "skipped", error: sent.error ?? "GA4 refused the event." };
  }

  if (!consent?.marketing) return { outcome: "skipped", error: `${CONSENT_DENIED}: the buyer did not grant marketing consent.` };
  const read = await tiktokEventsDocument.fromRows(settingRows, { encryptionKey: runtime.encryptionKey });
  const settings = read.value;
  if (!settings.isEnabled) return { outcome: "skipped", error: "not_configured: TikTok Events API is off." };
  if (!settings.pixelCode || !settings.accessToken) {
    return heldUntilSaved("The saved TikTok pixel code or access token is missing or cannot be read.");
  }
  const origin = storefrontOrigin(runtime.storefrontUrl);
  if (!origin) return { outcome: "skipped", error: "not_configured: the Store URL is not set." };
  const user = await tiktokUser({
    email: order.customerEmail,
    phone: order.customerPhone,
    externalId: order.customerId,
    ttp: signals?.ttp,
    ttclid: signals?.ttclid,
    ip: signals?.clientIp,
    userAgent: signals?.userAgent,
  });
  const pageUrl = new URL("/order-success", origin);
  pageUrl.searchParams.set("orderId", order.id);
  const sent = await sendTikTokPayload({
    event_source: "web",
    event_source_id: settings.pixelCode,
    ...(settings.testEventCode ? { test_event_code: settings.testEventCode } : {}),
    data: [buildTikTokPurchaseEvent({
      order: facts,
      lines,
      user,
      pageUrl: pageUrl.toString(),
      eventId: createMetaPurchaseEventId(order.id),
      limitedDataUse: !consent.saleOfData,
    })],
  }, settings.accessToken, runtime.fetcher);
  if (sent.setup) return heldUntilSaved(`TikTok refused the saved settings (${sent.error}).`);
  if (sent.ok) return { outcome: "sent", matchSignals: tiktokMatchSignals(user) };
  return sent.retryable ? { outcome: "failed", error: sent.error ?? "TikTok send failed." } : { outcome: "skipped", error: sent.error ?? "TikTok refused the event." };
}

function ga4Identity(signals: OrderTrackingSignalsRow | undefined, consent: ConsentState | null): Ga4Identity {
  return {
    clientId: signals?.gaClientId ?? null,
    sessionId: signals?.gaSessionId ?? null,
    adsConsent: consent?.marketing === true,
  };
}

function storefrontOrigin(value: string | null | undefined): string | null {
  try {
    return value?.trim() ? new URL(value).origin : null;
  } catch {
    return null;
  }
}

/** Deletes finished deliveries past the retention, at most `limit`. */
export async function purgeFinishedTrackingDeliveries(db: Database, options: { limit: number; nowSeconds?: number }): Promise<number> {
  return (await finishedTrackingDeliveriesDelete(db, options)).length;
}

function finishedTrackingDeliveriesDelete(db: Database, options: { limit: number; nowSeconds?: number }) {
  const cutoff = (options.nowSeconds ?? Math.floor(Date.now() / 1000)) - TRACKING_DELIVERY_RETENTION_SECONDS;
  return db
    .delete(trackingDeliveries)
    .where(sql`${trackingDeliveries.id} IN (
      SELECT ${trackingDeliveries.id} FROM ${trackingDeliveries}
      WHERE ${lt(trackingDeliveries.createdAt, cutoff)} AND ${TRACKING_QUEUE.settled()}
      ORDER BY ${trackingDeliveries.createdAt} LIMIT ${Math.max(1, Math.floor(options.limit))}
    )`)
    .returning({ id: trackingDeliveries.id });
}
