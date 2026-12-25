// Courier tracking pushes (the courier port's `verifyWebhook`):
//
//   POST /webhooks/couriers/{provider}   an app courier (`<plugin id>:<provider id>`)
//
// The app authenticates the push before anything changes (its secret, header
// or signature, from its own settings). Exactly one active delivery provider
// row may use the courier, and shipments are scoped to it. A push is claimed
// once in webhook_events (event type `courier.<status>` or `courier.note`,
// which the payment webhook sweep excludes) and applied through the same
// shipment, fulfilment ledger and order sync as every courier. Only the
// port's validated answer is applied: a status from the port's set, short
// audit details, never the raw body; and only by the shipment machine
// (`applyCourierReport`): a report a settled shipment takes no move for holds
// it for staff with the report, never dropped. The courier's expected answer (status,
// headers, body: Pathao's integration secret header) comes from the app.

import { OpenAPIHono } from "@hono/zod-openapi";
import { apiNotFoundResponse } from "../../runtime/not-found";
import type { Context } from "hono";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { deliveryProviders, deliveryShipments, ShipmentStatus } from "@scalius/database/schema";
import { applyCourierReport, COURIER_REFERENCE_CODE_LENGTH, courierFor, updateOrderStatusFromShipment } from "@scalius/core/modules/delivery";
import { settleShipmentClaimForCourierPush, syncCourierFulfilmentFromShipment } from "@scalius/core/modules/fulfilment";
import {
  isQualifiedProviderId,
  providerErrorOf,
  type CourierWebhook,
  type CourierWebhookReply,
  type ProviderHttpRequest,
} from "@scalius/shared/plugins/providers";
import { requestCourierProviders } from "../../plugins/providers/courier";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import { sendOrderNotificationsForStatus, sendOrderStatusChangeNotification } from "../../utils/order-notifications";
import {
  claimProviderEvent,
  markWebhookEventFailed,
  markWebhookEventProcessed,
} from "../../utils/webhook-idempotency";
import { notificationSender } from "../../background/notification-sender";

type ShipmentRow = typeof deliveryShipments.$inferSelect;

const HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]{1,128}$/;

/** The push as the port carries it: the exact body, and only headers and query values within its bounds. */
async function toCourierRequest(c: Context): Promise<ProviderHttpRequest> {
  const headers: Record<string, string> = {};
  for (const [name, value] of c.req.raw.headers) {
    if (HEADER_NAME.test(name) && value.length <= 8192) headers[name] = value;
  }
  const query = Object.fromEntries(
    Object.entries(c.req.query()).filter(([key, value]) => key.length <= 128 && value.length <= 8192),
  );
  return { method: c.req.method, rawBody: await c.req.text(), headers, query };
}

function parseMetadata(value: string | null): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** The answer for an accepted push: the courier's expected reply, else a plain acknowledgement. */
function accepted(c: Context, reply: CourierWebhookReply | undefined, fallback: Record<string, unknown>): Response {
  if (!reply) return c.json(fallback);
  return c.json(reply.body ?? fallback, reply.status as 200, reply.headers ?? {});
}

/** Seconds a courier waits before resending a push whose first delivery is still being applied. */
const COURIER_PUSH_IN_FLIGHT_RETRY_SECONDS = 60;

/**
 * A resend while the first delivery's claim is still being applied: nothing
 * durable would replay it if that attempt died, so the courier must come back
 * (a stale claim is reclaimed after its lease). A failed row this request
 * could not reclaim was just reclaimed by another. Only an applied event is
 * a duplicate.
 */
function inFlight(c: Context, status: string | undefined): Response | null {
  if (status !== "processing" && status !== "retrying" && status !== "failed") return null;
  return retryLater(c);
}

/** Nothing was applied; the courier sends the push again. */
function retryLater(c: Context): Response {
  return c.json(
    { error: "This event can't be applied yet. Send it again shortly." },
    503,
    { "Retry-After": String(COURIER_PUSH_IN_FLIGHT_RETRY_SECONDS) },
  );
}

const confirmedExisting = sql`CASE WHEN json_valid(${deliveryShipments.metadata}) THEN json_extract(${deliveryShipments.metadata}, '$.unknownOutcomeResolution.outcome') END = 'confirmed_existing'`;

/** The order ID the courier was given for the booking (`courierReference`): the order's own for its first. */
const bookingReference = sql<string>`coalesce(CASE WHEN json_valid(${deliveryShipments.metadata}) THEN json_extract(${deliveryShipments.metadata}, '$.merchantOrderId') END, ${deliveryShipments.orderId})`;

/**
 * The shipment a push is about. By booking id; with the order number the
 * courier echoes, a booking id whose shipment belongs to another order is
 * refused, and a shipment of that order whose booking the courier confirmed
 * by lookup but whose id was never learned is bound to it (compare-and-set,
 * so a concurrent push binds it once).
 */
async function findPushShipment(
  db: Database,
  courierId: string,
  providerId: string,
  externalId: string,
  orderId: string | undefined,
): Promise<{ shipment: ShipmentRow | null; rejection?: "identity_conflict" | "ambiguous_recovery" }> {
  const scope = and(eq(deliveryShipments.providerType, courierId), eq(deliveryShipments.providerId, providerId));
  const exact = await db.select().from(deliveryShipments).where(and(eq(deliveryShipments.externalId, externalId), scope)).get();
  if (exact) {
    return orderId && orderId !== exact.orderId && !orderId.startsWith(`${exact.orderId}-`) ? { shipment: null, rejection: "identity_conflict" } : { shipment: exact };
  }
  if (!orderId) return { shipment: null };

  const recovered = await db.select().from(deliveryShipments)
    .where(and(inArray(deliveryShipments.orderId, [orderId, orderId.slice(0, -COURIER_REFERENCE_CODE_LENGTH - 1)]), eq(bookingReference, orderId), scope, confirmedExisting))
    .limit(2);
  if (recovered.length !== 1) {
    return { shipment: null, rejection: recovered.length > 1 ? "ambiguous_recovery" : undefined };
  }
  const candidate = recovered[0]!;
  if (candidate.externalId) {
    return candidate.externalId === externalId ? { shipment: candidate } : { shipment: null, rejection: "identity_conflict" };
  }
  const bound = await db.update(deliveryShipments).set({ externalId, updatedAt: new Date() })
    .where(and(eq(deliveryShipments.id, candidate.id), scope, isNull(deliveryShipments.externalId), confirmedExisting))
    .returning({ id: deliveryShipments.id });
  if (bound.length === 1) return { shipment: { ...candidate, externalId } };
  const concurrentlyBound = await db.select().from(deliveryShipments)
    .where(and(eq(deliveryShipments.id, candidate.id), eq(deliveryShipments.externalId, externalId), scope, confirmedExisting))
    .get();
  return concurrentlyBound ? { shipment: concurrentlyBound } : { shipment: null, rejection: "identity_conflict" };
}

/** Serves one courier's push. */
async function handleCourierWebhook(c: Context<{ Bindings: Env }>, courierId: string): Promise<Response> {
  const courier = await courierFor(requestCourierProviders(c), courierId);
  if (!courier?.verifyWebhook) return apiNotFoundResponse();
  const db = c.get("db") as Database;

  // Exactly one active row uses this courier: shipments are scoped to it.
  const rows = await db.select().from(deliveryProviders)
    .where(and(eq(deliveryProviders.type, courier.id), eq(deliveryProviders.isActive, true)))
    .orderBy(desc(deliveryProviders.updatedAt))
    .limit(2);
  if (rows.length !== 1) {
    console.warn(`[courier-webhook] ${courier.id} rejected: ${rows.length === 0 ? "no active provider" : "several active providers"}`);
    return c.json({ error: "Unauthorized" }, 401);
  }
  const provider = rows[0]!;

  const setup = await courier.setup(provider, getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>));
  if (setup.settings === null) {
    console.error(`[courier-webhook] ${courier.id} settings are not readable`);
    return c.json({ error: "Webhook settings unavailable" }, 503);
  }

  let verification: CourierWebhook;
  try {
    verification = await courier.verifyWebhook(await toCourierRequest(c), {
      settings: setup.settings,
      signal: new AbortController().signal,
      db,
    });
  } catch (error) {
    const failure = providerErrorOf(error);
    if (!failure) throw error;
    if (failure.category === "declined") {
      console.warn(`[courier-webhook] ${courier.id} rejected (${failure.code})`);
      return c.json({ error: "Unauthorized" }, 401);
    }
    // A missing secret or an unavailable check: nothing was applied, the courier comes back.
    console.error(`[courier-webhook] ${courier.id} verification unavailable (${failure.code})`);
    return c.json({ error: "Webhook verification unavailable" }, 503);
  }
  if (verification.status === "invalid") {
    if (verification.rejectStatus) {
      console.warn(`[courier-webhook] ${courier.id} rejected a malformed push`);
      return c.json({ error: verification.reason }, verification.rejectStatus as 400);
    }
    console.warn(`[courier-webhook] ${courier.id} rejected an unauthenticated push`);
    return c.json({ error: "Unauthorized" }, 401);
  }
  if (verification.status === "ignored") return accepted(c, verification.reply, { received: true });

  const { externalId, reply } = verification;
  const match = await findPushShipment(db, courier.id, provider.id, externalId, verification.orderId);
  if (match.rejection) console.warn(`[courier-webhook] ${courier.id} shipment match rejected: ${match.rejection}`);
  const shipment = match.shipment;
  if (!shipment) return accepted(c, reply, { received: true, ignored: true });

  if (verification.status === "note") {
    const claim = await claimProviderEvent(db, { provider: courier.id, eventType: "courier.note", sourceEventId: `${externalId}:${verification.eventId}` }, {
      provider: courier.id,
      eventType: "courier.note",
      orderId: shipment.orderId,
      result: { externalId },
    });
    if (!claim.claimed || !claim.claimId) {
      return inFlight(c, claim.existing?.status) ?? accepted(c, reply, { received: true, duplicate: true });
    }
    const held = { id: claim.id, claimId: claim.claimId };
    try {
      await db.update(deliveryShipments).set({
        lastChecked: new Date(),
        metadata: JSON.stringify({ ...parseMetadata(shipment.metadata), ...verification.details }),
      }).where(eq(deliveryShipments.id, shipment.id));
      await markWebhookEventProcessed(db, held, { externalId });
      return accepted(c, reply, { received: true });
    } catch (error) {
      console.error(`[courier-webhook] ${courier.id} note failed`, { errorName: error instanceof Error ? error.name : typeof error });
      await markWebhookEventFailed(db, held, { error: "courier_webhook_processing_failed" });
      return c.json({ error: "Internal processing error" }, 500);
    }
  }

  const { tracking } = verification;
  // The push proves the booking: an order still claimed by it (a booking whose
  // invocation died) is finished first, in this invocation, and the courier
  // is asked to resend: its status then applies in a fresh invocation (one
  // invocation could not afford both at small capacity). A booking still finishing, or
  // one held for staff, is never written over.
  const settled = await settleShipmentClaimForCourierPush(db, shipment.id);
  if (settled.state !== "ready") return retryLater(c);
  if (settled.finalized) {
    if (settled.finalized.orderStatusChanged) {
      await sendOrderNotificationsForStatus({
        db,
        send: notificationSender(c),
        orderIds: [settled.finalized.orderId],
        newStatus: settled.finalized.orderStatus,
        trackingByOrderId: { [settled.finalized.orderId]: settled.finalized.trackingId },
        dedupeKeyByOrderId: { [settled.finalized.orderId]: `shipment:${shipment.id}:order_${settled.finalized.orderStatus}` },
        source: "courier-webhook",
      });
    }
    return retryLater(c);
  }
  // The courier's own event id when it sends one, else the state it reports at its time.
  const sourceEventId = verification.eventId
    ? `${externalId}:${verification.eventId}`
    : `${externalId}:${tracking.status}:${tracking.rawStatus}:${tracking.updatedAt}`;
  const eventType = `courier.${tracking.status}`;
  const claim = await claimProviderEvent(db, { provider: courier.id, eventType, sourceEventId }, {
    provider: courier.id,
    eventType,
    orderId: shipment.orderId,
    result: { externalId, rawStatus: tracking.rawStatus },
  });
  if (!claim.claimed || !claim.claimId) {
    return inFlight(c, claim.existing?.status)
      ?? accepted(c, reply, { received: true, duplicate: true, status: claim.existing?.status ?? "unknown" });
  }
  const held = { id: claim.id, claimId: claim.claimId };

  try {
    // The report is applied by the shipment machine, never dropped.
    const applied = await applyCourierReport(db, shipment.id, {
      status: tracking.status,
      rawStatus: tracking.rawStatus,
      details: { ...(tracking.details ?? {}), lastWebhookAt: new Date().toISOString() },
      set: { lastChecked: new Date(), updatedAt: new Date() },
    });
    if (applied.outcome === "waiting") {
      // A shipment that became a reconciliation meanwhile waits for staff: the courier comes back.
      await markWebhookEventFailed(db, held, { error: "courier_webhook_shipment_held" });
      return retryLater(c);
    }
    if (applied.outcome === "stored") {
      // Held for a courier's report: this one is stored with the hold (staff decide on the latest), so it is acknowledged.
      await markWebhookEventProcessed(db, held, { externalId, status: ShipmentStatus.RECONCILE_REQUIRED, rawStatus: tracking.rawStatus, storedWithHold: true });
      return accepted(c, reply, { received: true, status: ShipmentStatus.RECONCILE_REQUIRED });
    }
    if (applied.outcome === "recorded") {
      // A late or vague report over a settled shipment: its words are kept, nothing moved, nothing waits.
      await markWebhookEventProcessed(db, held, { externalId, status: applied.status, rawStatus: tracking.rawStatus, recorded: true });
      return accepted(c, reply, { received: true, status: applied.status });
    }
    if (applied.outcome === "held") {
      // A settled shipment takes no move to this report: it now waits for
      // staff with it (the order shows it, its timeline says what the courier
      // reported). The push is acknowledged: staff own it now.
      await markWebhookEventProcessed(db, held, { externalId, status: ShipmentStatus.RECONCILE_REQUIRED, rawStatus: tracking.rawStatus, heldFrom: applied.previous });
      return accepted(c, reply, { received: true, status: ShipmentStatus.RECONCILE_REQUIRED });
    }

    // The ledger follows the parcel (F11): before the order moves for units
    // the courier holds, after it for units the courier never took.
    await syncCourierFulfilmentFromShipment(db, shipment.id, tracking.status);
    const statusResult = await updateOrderStatusFromShipment(db, shipment.id, tracking.status);
    await syncCourierFulfilmentFromShipment(db, shipment.id, tracking.status);
    await sendOrderStatusChangeNotification({
      db,
      send: notificationSender(c),
      statusChange: statusResult?.statusChange ?? null,
      trackingId: shipment.trackingId,
      source: "courier-webhook",
    });

    await markWebhookEventProcessed(db, held, {
      externalId,
      status: tracking.status,
      rawStatus: tracking.rawStatus,
      previousStatus: shipment.status,
    });
    return accepted(c, reply, { received: true, status: tracking.status });
  } catch (error) {
    console.error(`[courier-webhook] ${courier.id} processing failed`, { errorName: error instanceof Error ? error.name : typeof error });
    await markWebhookEventFailed(db, held, { error: "courier_webhook_processing_failed" });
    return c.json({ error: "Internal processing error" }, 500);
  }
}

const app = new OpenAPIHono<{ Bindings: Env }>();
app.post("/:provider", async (c): Promise<Response> => {
  const courierId = c.req.param("provider");
  if (!isQualifiedProviderId(courierId)) return apiNotFoundResponse();
  return handleCourierWebhook(c, courierId);
});
export const courierWebhookRoutes = app;
