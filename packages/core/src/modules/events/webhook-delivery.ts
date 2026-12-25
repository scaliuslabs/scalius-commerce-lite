// Webhook deliveries (COMMERCE-HOOKS H3). One `webhook_event_deliveries` row per
// (subscription, event) is the delivery's durable state and its bounded
// attempt log: attempts, the last attempt's HTTP status, duration and a short
// masked response excerpt, never a full response body.
//
// A delivery POSTs `{id, topic, apiVersion, occurredAt, resource, facts,
// data}` where `data` is the resource's sealed representation (H5) as the
// endpoint's `customerData` lets it see it,
// signed `Scalius-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t.body)>`,
// with `Scalius-Event-Id` as the receiver's idempotency key. Failures retry 8
// attempts over about 23 hours; an endpoint failing for a day is disabled
// (`disabled_reason = failing`), which the dashboard shows as a notice.

import { replaceEmailAddresses } from "@scalius/shared/text-scan";
import type { Database } from "@scalius/database/client";
import { safeBatch } from "@scalius/database/client";
import {
  eventOutbox,
  type EventOutboxRow,
  pluginEventDeliveries,
  pluginInstallations,
  webhookDeliveries,
  webhookSubscriptions,
  type WebhookDelivery,
  type WebhookDeliveryStatus,
  type WebhookSubscription,
} from "@scalius/database/schema";
import {
  WEBHOOK_API_VERSION_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TEST_TOPIC,
  WEBHOOK_TOPIC_HEADER,
  eventDataTruncation,
  projectEventRepresentation,
  signWebhookPayload,
  topicMatchesAnyFilter,
  type EventRepresentation,
  type EventTopicFilter,
} from "@scalius/shared/events";
import type { ProtectedCustomerData } from "@scalius/shared/plugins/protected-data";
import { pluginScopePermissions } from "@scalius/shared/plugins/scopes";
import { checkOutboundUrl } from "@scalius/shared/outbound-url";
import { providerFetch } from "../../integrations/provider-fetch";
import { and, asc, desc, eq, gte, inArray, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { ConflictError, NotFoundError, ValidationError } from "../../errors";
import {
  toOutboxEvent,
  type EventFanOutTarget,
  type FannedOutDelivery,
  type OutboxEvent,
} from "./event-outbox";
import { mayHearOf } from "./event-readers";
import { appReceivesResource, parseStoredCustomerData, parseStoredTopicFilters, readWebhookSecret, type AppWebhookAccess } from "./webhook-subscriptions";
import { eventFilterCovered, isPluginHostAllowed } from "@scalius/shared/plugins/manifest";
import { drainEvent, drainEventsSource, eventAfterSubscriptionStart } from "./event-start-fence";
import { leasedQueue, NEVER_DUE, type QueueSet } from "../../utils/leased-queue";
import { jsonChunks } from "../../utils/json-chunks";

export const WEBHOOK_MAX_ATTEMPTS = 8;
/** Delay after attempt n (1-based) fails; 7 waits over about 22.6 hours. */
export const WEBHOOK_RETRY_DELAYS_SECONDS = [60, 300, 1_800, 3_600, 10_800, 21_600, 43_200] as const;

/** Webhook event deliveries on the queue kernel (utils/leased-queue.ts). */
export const WEBHOOK_DELIVERY_QUEUE = leasedQueue(webhookDeliveries, {
  name: "webhook delivery",
  states: { waiting: "pending", running: "processing", retrying: "failed", done: "succeeded", givenUp: "exhausted", cancelled: "cancelled" },
  base: "wh",
  leaseSeconds: 120,
  maxAttempts: WEBHOOK_MAX_ATTEMPTS,
  backoff: WEBHOOK_RETRY_DELAYS_SECONDS,
  doneAt: "deliveredAt",
  errorLength: 500,
  cancels: true,
  staffRetry: true,
});
/** An endpoint failing this long, with a full retry cycle of failures, is disabled. */
export const WEBHOOK_DISABLE_AFTER_FAILING_SECONDS = 24 * 60 * 60;
export const WEBHOOK_DISABLE_MIN_FAILURES = WEBHOOK_MAX_ATTEMPTS;
export const WEBHOOK_REQUEST_TIMEOUT_MS = 10_000;
export const WEBHOOK_RESPONSE_EXCERPT_LENGTH = 256;
/** Bodies above this carry the truncation shape in `data` (`{ truncated: true, id, fetch }`). */
export const WEBHOOK_MAX_BODY_BYTES = 512 * 1024;
export const MAX_DELIVERY_FLUSH_LIMIT = 200;
const USER_AGENT = "Scalius-Webhooks/1.0";

const normalizeError = WEBHOOK_DELIVERY_QUEUE.error;

/** `whd_` + epoch milliseconds + 12 random hex: unique and time-sortable like event ids. */
export function newDeliveryId(nowMs = Date.now()): string {
  return `whd_${Math.floor(nowMs)}${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

// ── Response excerpt masking ──────────────────────────────────────────────

/**
 * At most 256 printable characters of a receiver's response, with anything
 * that could be a contact, a number or a credential masked. Response bodies
 * are the receiver's data: keep only enough to debug a status.
 */
export function maskResponseExcerpt(text: string, secret?: string | null): string | null {
  let value = text.slice(0, 4 * WEBHOOK_RESPONSE_EXCERPT_LENGTH);
  if (secret) value = value.split(secret).join("[secret]");
  value = replaceEmailAddresses(withoutControlCharacters(value))
    .replace(/\b(bearer|basic)\s+[^\s"',;]+/gi, "$1 [redacted]")
    .replace(/[A-Za-z0-9_\-+/=]{24,}/g, "[redacted]")
    .replace(/\+?\d[\d\s-]{6,}\d/g, "[number]")
    .replace(/\s+/g, " ")
    .trim();
  if (!value) return null;
  return value.length > WEBHOOK_RESPONSE_EXCERPT_LENGTH ? `${value.slice(0, WEBHOOK_RESPONSE_EXCERPT_LENGTH - 1)}…` : value;
}

async function readResponseExcerpt(response: Response, secret: string): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (received < 2048) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      received += value.byteLength;
    }
  } catch {
    // A body that fails mid-read still yields its status.
  } finally {
    reader.cancel().catch(() => undefined);
  }
  if (chunks.length === 0) return null;
  const bytes = new Uint8Array(Math.min(received, 2048));
  let offset = 0;
  for (const chunk of chunks) {
    const slice = chunk.subarray(0, Math.max(0, bytes.length - offset));
    bytes.set(slice, offset);
    offset += slice.byteLength;
    if (offset >= bytes.length) break;
  }
  return maskResponseExcerpt(new TextDecoder().decode(bytes), secret);
}

// ── One HTTP attempt ──────────────────────────────────────────────────────

export interface WebhookAttemptResult {
  ok: boolean;
  responseStatus: number | null;
  durationMs: number;
  responseExcerpt: string | null;
  error: string | null;
  /** A 429's `Retry-After`, in seconds (at most the longest retry delay). */
  retryAfterSeconds?: number | null;
}

/** The longest scheduled retry delay: a `Retry-After` past it is held to it. */
const MAX_RETRY_AFTER_SECONDS = WEBHOOK_RETRY_DELAYS_SECONDS[WEBHOOK_RETRY_DELAYS_SECONDS.length - 1]!;

/** A `Retry-After` (seconds or an HTTP date) in whole seconds, held to MAX_RETRY_AFTER_SECONDS; null for none. */
function retryAfterSeconds(value: string | null): number | null {
  const raw = value?.trim();
  if (!raw) return null;
  const seconds = /^\d+$/.test(raw) ? Number(raw) : (Date.parse(raw) - Date.now()) / 1000;
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(seconds)) : null;
}

/**
 * Whether a failed send is about the endpoint (no answer, a server error, a
 * throttle, a redirect, a refused URL), so its other rows would fail too, and
 * not about this one payload (any other 4xx), which backs off alone.
 */
export function failureHoldsEndpoint(result: Pick<WebhookAttemptResult, "responseStatus">): boolean {
  const status = result.responseStatus;
  return status === null || status >= 500 || status === 429 || status === 408 || (status >= 300 && status < 400);
}

export type WebhookFetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * POSTs one signed body. The URL is re-checked (SSRF guard) before every
 * attempt, redirects are never followed and the request times out.
 */
export async function sendWebhookRequest(options: {
  url: string;
  secret: string;
  body: string;
  eventId: string;
  topic: string;
  apiVersion: string;
  fetch?: WebhookFetch;
  timeoutMs?: number;
  nowSeconds?: number;
}): Promise<WebhookAttemptResult> {
  const check = checkOutboundUrl(options.url);
  if (!check.ok) {
    return { ok: false, responseStatus: null, durationMs: 0, responseExcerpt: null, error: `url_refused: ${check.issue}` };
  }
  const timestamp = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const signature = await signWebhookPayload(options.secret, timestamp, options.body);
  const timeoutMs = options.timeoutMs ?? WEBHOOK_REQUEST_TIMEOUT_MS;
  const started = Date.now();
  try {
    const response = await providerFetch(check.url.toString(), {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        [WEBHOOK_EVENT_ID_HEADER]: options.eventId,
        [WEBHOOK_TOPIC_HEADER]: options.topic,
        [WEBHOOK_API_VERSION_HEADER]: options.apiVersion,
        [WEBHOOK_SIGNATURE_HEADER]: signature,
      },
      body: options.body,
    }, { timeoutMs, ...(options.fetch ? { fetcher: options.fetch as typeof fetch } : {}) });
    const responseExcerpt = await readResponseExcerpt(response, options.secret);
    const durationMs = Date.now() - started;
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, responseStatus: response.status, durationMs, responseExcerpt, error: null };
    }
    const error = response.status >= 300 && response.status < 400
      ? "redirect_not_followed: answer with a 2xx status at the subscribed URL"
      : `http_${response.status}`;
    return {
      ok: false,
      responseStatus: response.status,
      durationMs,
      responseExcerpt,
      error,
      ...(response.status === 429 ? { retryAfterSeconds: retryAfterSeconds(response.headers.get("Retry-After")) } : {}),
    };
  } catch (error) {
    const durationMs = Date.now() - started;
    const name = error instanceof Error ? error.name : "";
    const message = name === "ProviderTimeoutError" || name === "TimeoutError" || name === "AbortError"
      ? `timeout: no response within ${Math.round(timeoutMs / 1000)} s`
      : `network_error: ${normalizeError(error)}`;
    return { ok: false, responseStatus: null, durationMs, responseExcerpt: null, error: message };
  }
}

// ── Representation and body ───────────────────────────────────────────────

/**
 * The resource's sealed representation in full (`EVENT_REPRESENTATION_SCHEMAS`,
 * built through `buildEventRepresentation`), or null when it no longer exists.
 * The API layer reads it; each delivery then applies its subscription's
 * `customerData` (COMMERCE-HOOKS H5).
 */
export type WebhookRepresentationResolver = (event: OutboxEvent) => Promise<EventRepresentation | null>;

/**
 * The signed body: the envelope with the representation as this endpoint may
 * see it (protected fields outside `customerData` read null; an app's own
 * endpoint sees only its own app-owned answers, `appId`). A body above
 * 512 KiB carries the documented truncation shape in `data` instead (the id
 * and the operation that reads it), never a silent null.
 */
export function buildWebhookBody(
  event: OutboxEvent,
  apiVersion: string,
  data: EventRepresentation | null,
  customerData: ReadonlySet<ProtectedCustomerData> = new Set(),
  appId: string | null = null,
): string {
  const envelope = {
    id: event.id,
    topic: event.topic,
    apiVersion,
    occurredAt: new Date(event.occurredAt * 1000).toISOString(),
    resource: { type: event.resourceType, id: event.resourceId },
    facts: event.facts,
    data: data ? projectEventRepresentation(event.resourceType, data, customerData, appId) : null,
  };
  const body = JSON.stringify(envelope);
  if (new TextEncoder().encode(body).byteLength <= WEBHOOK_MAX_BODY_BYTES) return body;
  return JSON.stringify({
    ...envelope,
    data: eventDataTruncation(event.resourceType, event.resourceId, event.facts as Record<string, unknown>),
  });
}

// ── Fan-out target ────────────────────────────────────────────────────────

/** The permissions each app's grant confers (none without one). */
async function grantedPermissions(db: Database, pluginIds: readonly string[]): Promise<Map<string, ReadonlySet<string>>> {
  if (pluginIds.length === 0) return new Map();
  const rows = await db.select({ pluginId: pluginInstallations.pluginId, grantJson: pluginInstallations.grantJson })
    .from(pluginInstallations)
    .where(inArray(pluginInstallations.pluginId, [...new Set(pluginIds)]));
  return new Map(rows.map((row) => {
    const { scopes } = JSON.parse(row.grantJson ?? "{}") as { scopes?: unknown };
    return [row.pluginId, pluginScopePermissions(Array.isArray(scopes) ? scopes.map(String) : [])];
  }));
}

export const webhookFanOutTarget: EventFanOutTarget = {
  name: "webhooks",
  async hasSubscribers(db) {
    const row = await db
      .select({ id: webhookSubscriptions.id })
      .from(webhookSubscriptions)
      .where(eq(webhookSubscriptions.status, "active"))
      .limit(1)
      .get();
    return Boolean(row);
  },
  async fanOut(db, events) {
    if (events.length === 0) return [];
    // One read for the whole drain: each active endpoint paired with each
    // event it started before. Endpoints created after an event never receive
    // it, and an app's only while the app is active (each delivery re-checks
    // its grant).
    const pairs = await db
      .select({ id: webhookSubscriptions.id, topics: webhookSubscriptions.topics, pluginId: webhookSubscriptions.pluginId, eventId: drainEvent.id })
      .from(webhookSubscriptions)
      .innerJoin(drainEventsSource(events), eventAfterSubscriptionStart(
        drainEvent, webhookSubscriptions.createdAt, webhookSubscriptions.eventStartExclusions,
      ))
      .where(and(
        eq(webhookSubscriptions.status, "active"),
        sql`(${webhookSubscriptions.pluginId} IS NULL OR EXISTS (
          SELECT 1 FROM ${pluginInstallations}
          WHERE ${pluginInstallations.pluginId} = ${webhookSubscriptions.pluginId} AND ${pluginInstallations.status} = 'active'
        ))`,
      ))
      .all();
    const byId = new Map(events.map((event) => [event.id, event]));
    const nowMs = Date.now();
    const wanted = pairs.flatMap((pair) => {
      const event = byId.get(pair.eventId);
      return event && topicMatchesAnyFilter(event.topic, parseStoredTopicFilters(pair.topics)) ? [{ pair, event }] : [];
    });
    // Which apps may hear of an object record is their grant's to say: read only when one listens to one.
    const permissions = await grantedPermissions(db, wanted.flatMap(({ pair, event }) => (pair.pluginId && event.resourceType === "object" ? [pair.pluginId] : [])));
    const rows = wanted.flatMap(({ pair, event }) => {
      if (!mayHearOf(pair.pluginId ? { pluginId: pair.pluginId, permissions: permissions.get(pair.pluginId) ?? new Set() } : null, event)) return [];
      return [{ i: pair.id, e: event.id, t: event.topic, rt: event.resourceType, r: event.resourceId }];
    }).map((row, index) => ({ ...row, d: newDeliveryId(nowMs + index) }));
    if (rows.length === 0) return [];

    // One round trip: every delivery row (a bound JSON value per part, each
    // far below D1's value limit), then those still waiting. A redelivered
    // event adds nothing and re-sends only its waiting deliveries.
    const inserts = jsonChunks(rows).map((part) =>
      // Every column, in the table's order (an INSERT ... SELECT names them all).
      db.insert(webhookDeliveries).select(sql`
        SELECT CAST(json_extract(value, '$.d') AS TEXT), CAST(json_extract(value, '$.i') AS TEXT), CAST(json_extract(value, '$.e') AS TEXT),
          'event', CAST(json_extract(value, '$.t') AS TEXT), CAST(json_extract(value, '$.rt') AS TEXT), CAST(json_extract(value, '$.r') AS TEXT),
          'pending', 0, unixepoch(), NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, unixepoch(), unixepoch()
        FROM json_each(${part}) WHERE 1 = 1`).onConflictDoNothing() as unknown as BatchItem<"sqlite">);
    const results = await safeBatch(db, [
      ...inserts,
      db.select({ id: webhookDeliveries.id, eventId: webhookDeliveries.eventId })
        .from(webhookDeliveries)
        .where(and(
          sql`${webhookDeliveries.eventId} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify([...new Set(rows.map((row) => row.e))])}))`,
          eq(webhookDeliveries.status, "pending"),
        )) as unknown as BatchItem<"sqlite">,
    ] as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    const pending = results[results.length - 1];
    return (pending as Array<{ id: string; eventId: string }>)
      .map((row): FannedOutDelivery => ({ type: "webhooks.deliver", deliveryId: row.id, eventId: row.eventId }));
  },
};

// ── Delivery processing ───────────────────────────────────────────────────

/**
 * Whether `listDueWebhookDeliveries` would find a row: one bounded index
 * probe per due state (the scheduled drain runs only when one finds a row).
 */
export function webhookDeliveryDueProbes(db: Database) {
  return WEBHOOK_DELIVERY_QUEUE.dueBranches().map((branch) =>
    db.select({ id: webhookDeliveries.id }).from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.kind, "event"), branch)).limit(1));
}

export type WebhookDeliveryOutcome =
  | {
    status: "succeeded" | "failed" | "exhausted" | "cancelled";
    deliveryId: string;
    subscriptionDisabled: boolean;
    retryInSeconds: number | null;
    /** A failed send that reached the endpoint and counted against it (not the platform's own fault). */
    endpointFailed?: boolean;
    /** That failure was about the endpoint (`failureHoldsEndpoint`): its other rows wait; a payload's own 4xx leaves them going. */
    holdsEndpoint?: boolean;
    /** The wait the endpoint named (a 429's `Retry-After`). */
    retryAfterSeconds?: number | null;
  }
  | { status: "skipped"; deliveryId: string; reason: "missing" | "not_due" };

/**
 * Sends one delivery: claims it, builds and signs the
 * body, POSTs it, records the attempt and the endpoint's health, and returns
 * when to retry. Only infrastructure errors (the database) throw.
 */
export async function processWebhookDelivery(options: {
  db: Database;
  deliveryId: string;
  encryptionKey: string | undefined;
  resolveRepresentation: WebhookRepresentationResolver;
  fetch?: WebhookFetch;
  onSubscriptionDisabled?: (subscription: { id: string; url: string }) => Promise<void>;
  /**
   * An app-owned subscription's live grant (null: the app is not active).
   * Without it, app-owned deliveries are cancelled: they never send on a
   * grant nobody checked.
   */
  appAccess?: (pluginId: string) => Promise<AppWebhookAccess | null>;
  /** Sent by itself (a delivery that keeps dying): no other send shares its invocation's fate. */
  alone?: boolean;
}): Promise<WebhookDeliveryOutcome> {
  const { db, deliveryId } = options;
  // Counted at claim, so a crash mid-attempt still uses one up; spent, it is exhausted instead.
  const claimed = await WEBHOOK_DELIVERY_QUEUE.claim(db, and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.kind, "event"))!, { alone: options.alone === true })
    .returning();
  const delivery = claimed[0];
  if (!delivery) {
    const exists = await db.select({ id: webhookDeliveries.id }).from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId)).get();
    return { status: "skipped", deliveryId, reason: exists ? "not_due" : "missing" };
  }
  if (delivery.status !== "processing") return { status: "exhausted", deliveryId, subscriptionDisabled: false, retryInSeconds: null };
  const claimId = delivery.claimId!;

  // The endpoint and the event in one round trip.
  const [subscriptionRows, eventRows] = await safeBatch(db, [
    db.select().from(webhookSubscriptions).where(eq(webhookSubscriptions.id, delivery.subscriptionId)).limit(1),
    db.select().from(eventOutbox).where(eq(eventOutbox.id, delivery.eventId ?? "")).limit(1),
  ]);
  const subscription = (subscriptionRows as WebhookSubscription[])[0];
  const eventRow = delivery.eventId ? (eventRows as EventOutboxRow[])[0] : undefined;
  if (!subscription || subscription.status !== "active") {
    await cancelDelivery(db, delivery, claimId, "subscription_disabled");
    return { status: "cancelled", deliveryId, subscriptionDisabled: false, retryInSeconds: null };
  }
  const event = eventRow ? toOutboxEvent(eventRow) : null;
  if (!event) {
    await cancelDelivery(db, delivery, claimId, eventRow ? "event_unreadable" : "event_pruned");
    return { status: "cancelled", deliveryId, subscriptionDisabled: false, retryInSeconds: null };
  }
  // An app's endpoint delivers only within its app's live grant.
  let customerData = new Set(parseStoredCustomerData(subscription.customerData));
  if (subscription.pluginId) {
    const access = options.appAccess ? await options.appAccess(subscription.pluginId) : null;
    const refusal = appDeliveryRefusal(access, subscription.pluginId, subscription.url, event);
    if (refusal) {
      await cancelDelivery(db, delivery, claimId, refusal);
      return { status: "cancelled", deliveryId, subscriptionDisabled: false, retryInSeconds: null };
    }
    customerData = new Set([...customerData].filter((category) => access!.customerData.includes(category)));
  }

  const secret = await readWebhookSecret(subscription, options.encryptionKey);
  let body: string | null = null;
  let internalError: string | null = secret ? null : "signing_secret_unreadable: check CREDENTIAL_ENCRYPTION_KEY, then rotate the secret";
  if (secret) {
    try {
      body = buildWebhookBody(
        event,
        subscription.apiVersion,
        await options.resolveRepresentation(event),
        customerData,
        subscription.pluginId ?? null,
      );
    } catch (error) {
      internalError = `representation_failed: ${normalizeError(error)}`;
    }
  }

  // Our own failures (secret, representation) retry without counting against
  // the endpoint's health.
  if (!secret || body === null) {
    return recordFailure(options, delivery, subscription, claimId, {
      ok: false,
      responseStatus: null,
      durationMs: 0,
      responseExcerpt: null,
      error: internalError ?? "delivery_not_built",
    }, { countsAgainstEndpoint: false });
  }

  const result = await sendWebhookRequest({
    url: subscription.url,
    secret,
    body,
    eventId: event.id,
    topic: event.topic,
    apiVersion: subscription.apiVersion,
    fetch: options.fetch,
  });
  if (result.ok) {
    await safeBatch(db, [
      // A send the next claim gave up while it was still running did go out: its success stands.
      WEBHOOK_DELIVERY_QUEUE.finish(db, eq(webhookDeliveries.id, deliveryId), WEBHOOK_DELIVERY_QUEUE.heldBy(claimId), attemptColumns(result)),
      db.update(webhookSubscriptions)
        .set({ failureStreak: 0, failingSince: null, lastSuccessAt: sql`unixepoch()`, updatedAt: sql`unixepoch()` })
        .where(eq(webhookSubscriptions.id, subscription.id)),
      // The endpoint answers again: the rows that waited for it go on.
      ...(subscription.failureStreak > 0 ? [resumeEndpointDeliveries(db, subscription.id)] : []),
    ] as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    return { status: "succeeded", deliveryId, subscriptionDisabled: false, retryInSeconds: null };
  }
  const urlRefused = result.error?.startsWith("url_refused") ?? false;
  // A URL the guard refuses will never be accepted: stop retrying it.
  return recordFailure(options, delivery, subscription, claimId, result, {
    countsAgainstEndpoint: true,
    terminal: urlRefused,
  });
}

/** Why an app's delivery may not send under its live grant, or null when it may. */
function appDeliveryRefusal(access: AppWebhookAccess | null, pluginId: string, url: string, event: OutboxEvent): string | null {
  if (!access) return "app_inactive";
  if (!eventFilterCovered(event.topic, access.topics)) return "app_topic_not_granted";
  // The body carries the whole record: only while the live grant may read it.
  if (!appReceivesResource(access, event.resourceType) || !mayHearOf({ pluginId, permissions: access.permissions }, event)) return "app_read_not_granted";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "app_host_not_granted";
  }
  return isPluginHostAllowed(parsed.hostname, access.allowedHosts, parsed.port) ? null : "app_host_not_granted";
}

async function cancelDelivery(db: Database, delivery: WebhookDelivery, claimId: string, reason: string): Promise<void> {
  await WEBHOOK_DELIVERY_QUEUE.cancel(db, eq(webhookDeliveries.id, delivery.id), reason, WEBHOOK_DELIVERY_QUEUE.heldBy(claimId));
}

/** What an attempt that reached the endpoint (or tried to) records. */
function attemptColumns(result: Pick<WebhookAttemptResult, "responseStatus" | "durationMs" | "responseExcerpt">): QueueSet<typeof webhookDeliveries> {
  return { lastAttemptAt: sql`unixepoch()`, responseStatus: result.responseStatus, durationMs: result.durationMs, responseExcerpt: result.responseExcerpt };
}

async function recordFailure(
  options: Parameters<typeof processWebhookDelivery>[0],
  delivery: WebhookDelivery,
  subscription: WebhookSubscription,
  claimId: string,
  result: WebhookAttemptResult,
  policy: { countsAgainstEndpoint: boolean; terminal?: boolean },
): Promise<WebhookDeliveryOutcome> {
  const { db } = options;
  const failed = WEBHOOK_DELIVERY_QUEUE.fail(db, eq(webhookDeliveries.id, delivery.id), WEBHOOK_DELIVERY_QUEUE.heldBy(claimId), Number(delivery.attempts), result.error || null, {
    // A throttled endpoint is not asked again before the wait it named.
    notBefore: result.retryAfterSeconds,
    terminal: policy.terminal,
    set: attemptColumns(result),
  });
  const { gaveUp: exhausted, retryInSeconds } = failed;
  const statements: BatchItem<"sqlite">[] = [failed.statement];
  if (policy.countsAgainstEndpoint) {
    statements.push(
      db.update(webhookSubscriptions)
        .set({
          failureStreak: sql`${webhookSubscriptions.failureStreak} + 1`,
          failingSince: sql`COALESCE(${webhookSubscriptions.failingSince}, unixepoch())`,
          lastFailureAt: sql`unixepoch()`,
          updatedAt: sql`unixepoch()`,
        })
        .where(eq(webhookSubscriptions.id, subscription.id)),
    );
  }
  await safeBatch(db, statements);

  let subscriptionDisabled = false;
  if (policy.countsAgainstEndpoint) {
    const disabled = await db
      .update(webhookSubscriptions)
      .set({
        status: "disabled",
        disabledReason: "failing",
        disabledAt: sql`unixepoch()`,
        version: sql`${webhookSubscriptions.version} + 1`,
        updatedAt: sql`unixepoch()`,
      })
      .where(and(
        eq(webhookSubscriptions.id, subscription.id),
        eq(webhookSubscriptions.status, "active"),
        gte(webhookSubscriptions.failureStreak, WEBHOOK_DISABLE_MIN_FAILURES),
        lte(webhookSubscriptions.failingSince, sql`unixepoch() - ${WEBHOOK_DISABLE_AFTER_FAILING_SECONDS}`),
      ))
      .returning({ id: webhookSubscriptions.id, url: webhookSubscriptions.url });
    if (disabled[0]) {
      subscriptionDisabled = true;
      // Its waiting rows end now, in one statement, instead of each being listed and cancelled in turn.
      await WEBHOOK_DELIVERY_QUEUE.cancel(db, and(
        eq(webhookDeliveries.subscriptionId, subscription.id),
        // This one keeps the failure that disabled it (its next claim cancels it).
        sql`${webhookDeliveries.id} <> ${delivery.id}`,
      ), "subscription_disabled");
      // Ids only in logs; the URL is merchant configuration, not buyer data.
      console.warn(`[webhooks] Subscription ${disabled[0].id} disabled after sustained delivery failure`);
      await options.onSubscriptionDisabled?.(disabled[0]).catch((error: unknown) => {
        console.warn(`[webhooks] Disabled-subscription notice for ${disabled[0]!.id} failed:`, normalizeError(error));
      });
    }
  }

  return {
    status: exhausted ? "exhausted" : "failed",
    deliveryId: delivery.id,
    subscriptionDisabled,
    retryInSeconds,
    ...(policy.countsAgainstEndpoint ? { endpointFailed: true, holdsEndpoint: failureHoldsEndpoint(result), retryAfterSeconds: result.retryAfterSeconds } : {}),
  };
}

// ── Scheduled drain ───────────────────────────────────────────────────────

/**
 * Due rows a drain looks at per due state: the oldest, through the due index,
 * whatever the backlog. A failing endpoint has one row due at a time
 * (`deferDueEndpointDeliveries`), so the slice is never one endpoint's backlog.
 */
const DUE_SLICE_PER_STATE = 100;

/**
 * Due retries and expired leases: the ids a drain sends next. It reads a
 * bounded slice (the oldest `DUE_SLICE_PER_STATE` of each due state, each an
 * index walk that stops at its limit, never a scan or a sort of the
 * backlog), then takes endpoints in turn within it: every endpoint's oldest
 * row, then every second one, so one endpoint's backlog never fills the drain
 * while another endpoint's rows wait.
 */
export async function listDueWebhookDeliveries(db: Database, limit = MAX_DELIVERY_FLUSH_LIMIT): Promise<string[]> {
  return (await listDueWebhookDeliveryTargets(db, limit)).map((row) => row.id);
}

/**
 * `listDueWebhookDeliveries` with each row's endpoint (its subscription), so a
 * drain can keep an endpoint in one lane, and whether it lapsed again after a
 * claim took it back (it keeps dying) with its attempts, so a drain sends
 * those alone, least tried first.
 */
export async function listDueWebhookDeliveryTargets(db: Database, limit = MAX_DELIVERY_FLUSH_LIMIT): Promise<Array<{ id: string; subscriptionId: string; lapsed: boolean; attempts: number }>> {
  const take = Math.max(1, Math.min(limit, MAX_DELIVERY_FLUSH_LIMIT));
  const slice = Math.max(take, DUE_SLICE_PER_STATE);
  // One equality on status each, so the (status, next_attempt_at) index gives the order and the LIMIT stops the walk.
  const waiting = (status: "pending" | "failed") => db
    .select({ id: webhookDeliveries.id, subscriptionId: webhookDeliveries.subscriptionId, at: webhookDeliveries.nextAttemptAt, attempts: webhookDeliveries.attempts, status: webhookDeliveries.status, claimId: webhookDeliveries.claimId })
    .from(webhookDeliveries)
    .where(and(eq(webhookDeliveries.status, status), lte(webhookDeliveries.nextAttemptAt, sql`unixepoch()`), eq(webhookDeliveries.kind, "event")))
    .orderBy(asc(webhookDeliveries.nextAttemptAt))
    .limit(slice);
  const expired = db
    .select({ id: webhookDeliveries.id, subscriptionId: webhookDeliveries.subscriptionId, at: webhookDeliveries.claimExpiresAt, attempts: webhookDeliveries.attempts, status: webhookDeliveries.status, claimId: webhookDeliveries.claimId })
    .from(webhookDeliveries)
    .where(and(eq(webhookDeliveries.status, "processing"), lte(webhookDeliveries.claimExpiresAt, sql`unixepoch()`), eq(webhookDeliveries.kind, "event")))
    .orderBy(asc(webhookDeliveries.claimExpiresAt))
    .limit(slice);
  const states = await safeBatch(db, [waiting("pending"), waiting("failed"), expired] as never) as Array<Array<{ id: string; subscriptionId: string; at: number | null; attempts: number; status: string; claimId: string | null }>>;
  const oldest = states.flat()
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, slice);
  const turns = new Map<string, number>();
  return oldest
    .map((row) => {
      const turn = (turns.get(row.subscriptionId) ?? 0) + 1;
      turns.set(row.subscriptionId, turn);
      return { ...row, turn };
    })
    .sort((a, b) => a.turn - b.turn || (a.at ?? 0) - (b.at ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, take)
    .map((row) => ({ id: row.id, subscriptionId: row.subscriptionId, lapsed: row.status === "processing" && WEBHOOK_DELIVERY_QUEUE.claimKeepsDying(row.claimId), attempts: Number(row.attempts) }));
}

/**
 * How long after a failing endpoint's next try its other rows stay waiting:
 * one drain interval, so that try's answer is known before they come due.
 */
export const WEBHOOK_ENDPOINT_PARK_SECONDS = 60;

/** One endpoint's rows that wait for a try. */
const waitingRows = (subscriptionId: SQL | string) => and(
  eq(webhookDeliveries.kind, "event"),
  sql`${webhookDeliveries.subscriptionId} = ${subscriptionId}`,
  inArray(webhookDeliveries.status, WEBHOOK_DELIVERY_QUEUE.statuses("waiting", "retrying")),
)!;

/** When a row's own backoff ends (0: never tried), whatever its endpoint's failures made it wait. */
const ownRetryAt = sql`COALESCE(${webhookDeliveries.lastAttemptAt} + CASE ${webhookDeliveries.attempts} ${
  sql.join(WEBHOOK_RETRY_DELAYS_SECONDS.map((delay, index) => sql.raw(`WHEN ${index + 1} THEN ${delay}`)), sql` `)} END, 0)`;

/**
 * An endpoint that just failed a send for a reason about the endpoint
 * (`failureHoldsEndpoint`: a timeout, a refused connection, a 5xx, a 429;
 * never a 4xx about one payload, which backs off alone) is tried again with
 * one row, after as long as it has been failing (a minute at least, the
 * longest retry delay at most, never before the wait a 429 named). That row
 * is the one that has waited longest since its own last try, not the one that
 * just failed (nor one whose own backoff still runs): an endpoint that
 * refuses one kind of event with a 500 still gets the others. The rest wait WEBHOOK_ENDPOINT_PARK_SECONDS longer, for
 * that try's answer. Only rows about to come due move, so a dead endpoint's
 * backlog is written once per try, not once per new event. They were not
 * attempted, so their attempts stay as they were; the failed send counted
 * against the endpoint's health, which disables it after a day of failures.
 */
export async function deferDueEndpointDeliveries(db: Database, deliveryId: string, retryAfterSeconds?: number | null): Promise<void> {
  const failed = sql`(SELECT d.subscription_id FROM webhook_event_deliveries AS d WHERE d.id = ${deliveryId})`;
  const failingFor = sql`(SELECT unixepoch() - COALESCE(s.failing_since, unixepoch()) FROM webhook_subscriptions AS s WHERE s.id = ${failed})`;
  const atLeast = Math.max(WEBHOOK_ENDPOINT_PARK_SECONDS, retryAfterSeconds ?? 0);
  const wait = sql`max(${atLeast}, min(${MAX_RETRY_AFTER_SECONDS}, ${failingFor}))`;
  const [next] = await db.select({ id: webhookDeliveries.id, wait: sql<number>`${wait}`.as("wait") })
    .from(webhookDeliveries)
    .where(and(
      waitingRows(failed),
      sql`${webhookDeliveries.id} <> ${deliveryId}`,
      lte(ownRetryAt, sql`unixepoch() + ${atLeast}`),
      // Through the due index: an endpoint's delivered rows are never read.
      lt(webhookDeliveries.nextAttemptAt, NEVER_DUE),
    ))
    .orderBy(sql`COALESCE(${webhookDeliveries.lastAttemptAt}, ${webhookDeliveries.createdAt})`, asc(webhookDeliveries.id))
    .limit(1);
  // No other row waits: the failed one keeps its own backoff.
  if (!next) return;
  const seconds = Number(next.wait);
  await db.update(webhookDeliveries)
    .set({ nextAttemptAt: sql`unixepoch() + CASE WHEN ${webhookDeliveries.id} = ${next.id} THEN ${sql.raw(String(seconds))} ELSE ${sql.raw(String(seconds + WEBHOOK_ENDPOINT_PARK_SECONDS))} END` })
    .where(and(
      waitingRows(failed),
      // Due now, by the next drain or before the endpoint asked; a row already waiting longer keeps its time.
      lte(webhookDeliveries.nextAttemptAt, sql`unixepoch() + ${atLeast}`),
    ));
}

/** Rows an endpoint's failures made wait longer go back to their own time: now, or the backoff after their own last try. */
function resumeEndpointDeliveries(db: Database, subscriptionId: string) {
  return db.update(webhookDeliveries)
    .set({ nextAttemptAt: sql`max(unixepoch(), ${ownRetryAt})` })
    .where(and(
      waitingRows(subscriptionId),
      sql`${webhookDeliveries.nextAttemptAt} > unixepoch()`,
      sql`${webhookDeliveries.nextAttemptAt} > ${ownRetryAt}`,
    ));
}

// ── Admin actions and reads ───────────────────────────────────────────────

export interface WebhookDeliveryView {
  id: string;
  subscriptionId: string;
  eventId: string | null;
  kind: "event" | "test";
  topic: string;
  resourceType: string | null;
  resourceId: string | null;
  status: WebhookDeliveryStatus;
  attempts: number;
  maxAttempts: number;
  responseStatus: number | null;
  durationMs: number | null;
  responseExcerpt: string | null;
  error: string | null;
  nextAttemptAt: number | null;
  lastAttemptAt: number | null;
  deliveredAt: number | null;
  createdAt: number;
}

export function toWebhookDeliveryView(row: WebhookDelivery): WebhookDeliveryView {
  const waiting = row.status === "pending" || row.status === "failed";
  return {
    id: row.id,
    subscriptionId: row.subscriptionId,
    eventId: row.eventId ?? null,
    kind: row.kind,
    topic: row.topic,
    resourceType: row.resourceType ?? null,
    resourceId: row.resourceId ?? null,
    status: row.status,
    attempts: Number(row.attempts),
    maxAttempts: row.kind === "test" ? 1 : WEBHOOK_MAX_ATTEMPTS,
    responseStatus: row.responseStatus ?? null,
    durationMs: row.durationMs ?? null,
    responseExcerpt: row.responseExcerpt ?? null,
    error: row.lastError ?? null,
    nextAttemptAt: waiting && Number(row.nextAttemptAt) < NEVER_DUE ? Number(row.nextAttemptAt) : null,
    lastAttemptAt: row.lastAttemptAt ?? null,
    deliveredAt: row.deliveredAt ?? null,
    createdAt: Number(row.createdAt),
  };
}

export const DELIVERY_LIST_MAX_LIMIT = 100;

export async function listWebhookDeliveries(db: Database, subscriptionId: string, options: {
  status?: WebhookDeliveryStatus;
  cursor?: string;
  limit?: number;
}): Promise<{ deliveries: WebhookDeliveryView[]; nextCursor: string | null }> {
  const exists = await db.select({ id: webhookSubscriptions.id }).from(webhookSubscriptions).where(eq(webhookSubscriptions.id, subscriptionId)).get();
  if (!exists) throw new NotFoundError("Webhook not found");
  const limit = Math.max(1, Math.min(options.limit ?? 25, DELIVERY_LIST_MAX_LIMIT));
  const conditions = [
    eq(webhookDeliveries.subscriptionId, subscriptionId),
    options.status ? eq(webhookDeliveries.status, options.status) : undefined,
    options.cursor ? lt(webhookDeliveries.id, options.cursor) : undefined,
  ].filter((condition) => condition !== undefined);
  const rows = await db
    .select()
    .from(webhookDeliveries)
    .where(and(...conditions))
    .orderBy(desc(webhookDeliveries.id))
    .limit(limit + 1)
    .all();
  const page = rows.slice(0, limit);
  return {
    deliveries: page.map(toWebhookDeliveryView),
    nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
  };
}

/** Staff "Retry": a failed, exhausted or cancelled event delivery starts a fresh retry cycle now (the caller sends it). */
export async function retryWebhookDelivery(
  db: Database,
  subscriptionId: string,
  deliveryId: string,
): Promise<WebhookDeliveryView> {
  const subscription = await db
    .select({ status: webhookSubscriptions.status })
    .from(webhookSubscriptions)
    .where(eq(webhookSubscriptions.id, subscriptionId))
    .get();
  if (!subscription) throw new NotFoundError("Webhook not found");
  if (subscription.status !== "active") throw new ConflictError("Turn the webhook on before retrying its deliveries.");
  const rows = await WEBHOOK_DELIVERY_QUEUE.retry(db, and(
    eq(webhookDeliveries.id, deliveryId),
    eq(webhookDeliveries.subscriptionId, subscriptionId),
    eq(webhookDeliveries.kind, "event"),
    sql`${webhookDeliveries.eventId} IS NOT NULL`,
  )).returning();
  if (!rows[0]) {
    const existing = await db
      .select({ id: webhookDeliveries.id })
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.subscriptionId, subscriptionId)))
      .get();
    if (!existing) throw new NotFoundError("Delivery not found");
    throw new ValidationError("Only failed, exhausted or cancelled event deliveries can be retried.");
  }
  return toWebhookDeliveryView(rows[0]);
}

/**
 * Staff "Send test": one synchronous signed POST of a `webhook.test` body,
 * recorded as a `test` delivery. It never retries and never changes the
 * endpoint's health.
 */
export async function sendWebhookTest(
  db: Database,
  subscriptionId: string,
  options: { encryptionKey: string | undefined; fetch?: WebhookFetch },
): Promise<WebhookDeliveryView> {
  const subscription = await db.select().from(webhookSubscriptions).where(eq(webhookSubscriptions.id, subscriptionId)).get();
  if (!subscription) throw new NotFoundError("Webhook not found");
  const secret = await readWebhookSecret(subscription, options.encryptionKey);
  const testEventId = `evt_test_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const body = JSON.stringify({
    id: testEventId,
    topic: WEBHOOK_TEST_TOPIC,
    apiVersion: subscription.apiVersion,
    occurredAt: new Date().toISOString(),
    resource: null,
    facts: {},
    data: { subscriptionId: subscription.id, message: "Test delivery from Scalius. Answer with a 2xx status." },
  });
  const result: WebhookAttemptResult = secret
    ? await sendWebhookRequest({
      url: subscription.url,
      secret,
      body,
      eventId: testEventId,
      topic: WEBHOOK_TEST_TOPIC,
      apiVersion: subscription.apiVersion,
      fetch: options.fetch,
    })
    : { ok: false, responseStatus: null, durationMs: 0, responseExcerpt: null, error: "signing_secret_unreadable: check CREDENTIAL_ENCRYPTION_KEY, then rotate the secret" };
  const rows = await db
    .insert(webhookDeliveries)
    .values({
      id: newDeliveryId(),
      subscriptionId: subscription.id,
      eventId: null,
      kind: "test",
      topic: WEBHOOK_TEST_TOPIC,
      status: result.ok ? "succeeded" : "failed",
      attempts: 1,
      nextAttemptAt: NEVER_DUE,
      lastAttemptAt: sql`unixepoch()`,
      responseStatus: result.responseStatus,
      durationMs: result.durationMs,
      responseExcerpt: result.responseExcerpt,
      lastError: result.error ? normalizeError(result.error) : null,
      deliveredAt: result.ok ? sql`unixepoch()` : null,
    })
    .returning();
  return toWebhookDeliveryView(rows[0]!);
}

// ── Retention ─────────────────────────────────────────────────────────────

/** Dispatched events are kept a week; dead-lettered ones and deliveries a month. */
export const EVENT_RETENTION_SECONDS = 7 * 24 * 60 * 60;
export const DEAD_EVENT_RETENTION_SECONDS = 30 * 24 * 60 * 60;
export const DELIVERY_RETENTION_SECONDS = 30 * 24 * 60 * 60;
export const PRUNE_BATCH_SIZE = 500;

/**
 * Bounded deletes (at most 500 rows per table per run) of settled events and
 * terminal deliveries past retention. Deliveries keep their topic and
 * resource after their event is pruned (the foreign key sets null). An event
 * a delivery still waits for (an app that is off keeps its events,
 * plugins/event-deliveries.ts) stays until that delivery ends.
 */
export async function pruneEventsAndDeliveries(db: Database, nowSeconds = Math.floor(Date.now() / 1000)): Promise<{ events: number; deliveries: number }> {
  const deliveries = await db
    .delete(webhookDeliveries)
    .where(inArray(
      webhookDeliveries.id,
      db.select({ id: webhookDeliveries.id })
        .from(webhookDeliveries)
        .where(and(
          lt(webhookDeliveries.createdAt, nowSeconds - DELIVERY_RETENTION_SECONDS),
          // A `failed` delivery with a next attempt is still being retried: only one that is never tried again (a test send) goes.
          WEBHOOK_DELIVERY_QUEUE.settled(),
        ))
        .limit(PRUNE_BATCH_SIZE),
    ))
    .returning({ id: webhookDeliveries.id });
  const events = await db
    .delete(eventOutbox)
    .where(inArray(
      eventOutbox.id,
      db.select({ id: eventOutbox.id })
        .from(eventOutbox)
        .where(or(
          and(
            eq(eventOutbox.status, "dispatched"),
            lt(eventOutbox.dispatchedAt, nowSeconds - EVENT_RETENTION_SECONDS),
            sql`NOT EXISTS (SELECT 1 FROM ${pluginEventDeliveries} WHERE ${pluginEventDeliveries.eventId} = ${eventOutbox.id}
              AND ${pluginEventDeliveries.status} IN ('pending', 'processing', 'failed'))`,
            sql`NOT EXISTS (SELECT 1 FROM ${webhookDeliveries} WHERE ${webhookDeliveries.eventId} = ${eventOutbox.id}
              AND ${webhookDeliveries.status} IN ('pending', 'processing', 'failed'))`,
          ),
          and(eq(eventOutbox.status, "dead_lettered"), lt(eventOutbox.occurredAt, nowSeconds - DEAD_EVENT_RETENTION_SECONDS)),
        ))
        .limit(PRUNE_BATCH_SIZE),
    ))
    .returning({ id: eventOutbox.id });
  return { events: events.length, deliveries: deliveries.length };
}

/** Each run of C0 control characters or DEL becomes one space. */
function withoutControlCharacters(value: string): string {
  let out = "";
  let inRun = false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    const control = code < 0x20 || code === 0x7f;
    if (control && !inRun) out += " ";
    if (!control) out += character;
    inRun = control;
  }
  return out;
}
