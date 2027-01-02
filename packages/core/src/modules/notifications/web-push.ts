// Web Push (packages/plugin-sdk/docs/apps.md, "Push"): browsers that asked for
// notifications, for staff (the dashboard) and signed-in buyers (the
// storefront), and the delivery to them. The platform signs with VAPID
// (RFC 8292) using a key pair derived from SCALIUS_SECRET (no push service
// account, no new secret) and encrypts each message for its browser
// (RFC 8291). A push service that answers 404 or 410 has dropped the
// subscription: it is deleted. Endpoints, keys and payloads are never logged.

import { trimTrailingCharacter } from "@scalius/shared/text-scan";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { pushSubscriptions, type PushAudience } from "@scalius/database/schema";
import { staffPermissionSql, type StaffPermissionRequirement } from "@scalius/core/auth/rbac/helpers";
import { ValidationError } from "@scalius/core/errors";
import { readMasterSecret } from "@scalius/shared/runtime-secrets";
import type { PushNotification, PushSend, PushSendInput } from "@scalius/shared/plugins/providers";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { noSender, resolveAppProvider, type AppProviders } from "../../integrations/provider-port";
import { notificationsDocument } from "./documents";
import {
  deriveVapidKeys,
  isAllowedPushEndpoint,
  MAX_WEB_PUSH_PLAINTEXT,
  sendWebPush,
  WebPushError,
  type VapidKeys,
  type WebPushOutcome,
} from "../../integrations/web-push";

/** The most browsers one person keeps subscribed; a new one replaces the oldest. */
export const PUSH_SUBSCRIPTIONS_PER_OWNER = 10;
/** Owners per read (one bound parameter each, under D1's 100). */
const OWNER_CHUNK = 90;

export type PushOwner = { audience: "staff"; userId: string } | { audience: "customer"; customerId: string };
export type StaffPushRequirement = StaffPermissionRequirement | "self";

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  deviceLabel?: string | null;
}

/** One subscription as a send reads it. */
export interface StoredPushSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  /** The staff owner (null for a buyer's browser). */
  userId: string | null;
  customerId: string | null;
}

/** What the dashboard shows of a staff member's own devices. */
export interface PushDevice {
  id: string;
  deviceLabel: string | null;
  lastSuccessAt: Date | null;
  createdAt: Date;
  /** Sends that failed in a row since the last delivery (0 when the last one arrived). */
  failureCount: number;
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The browser's subscription (`PushSubscription.toJSON()`), checked; anything else is refused. */
export function parsePushSubscription(value: unknown): PushSubscriptionInput {
  const input = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown }; deviceLabel?: unknown } | null;
  const endpoint = typeof input?.endpoint === "string" ? input.endpoint.trim() : "";
  if (!endpoint || endpoint.length > 2048 || !isAllowedPushEndpoint(endpoint)) {
    throw new ValidationError("This browser's push service is not supported.");
  }
  const p256dh = typeof input?.keys?.p256dh === "string" ? trimTrailingCharacter(input.keys.p256dh, "=") : "";
  const auth = typeof input?.keys?.auth === "string" ? trimTrailingCharacter(input.keys.auth, "=") : "";
  // A 65-byte P-256 point is 87 base64url characters; a 16-byte secret 22.
  if (p256dh.length !== 87 || auth.length !== 22 || !BASE64URL.test(p256dh) || !BASE64URL.test(auth)) {
    throw new ValidationError("The browser sent an invalid push subscription.");
  }
  const label = typeof input?.deviceLabel === "string" ? input.deviceLabel.replace(/\s+/g, " ").trim().slice(0, 120) : "";
  return { endpoint, keys: { p256dh, auth }, deviceLabel: label || null };
}

type AddressEnv = { BETTER_AUTH_URL?: unknown; STOREFRONT_URL?: unknown };

/** Where browsers of this audience turn notifications on: the dashboard's origin for staff, the store's for buyers. */
export function pushAddress(env: AddressEnv, audience: PushAudience): string | null {
  const value = audience === "staff" ? env.BETTER_AUTH_URL : env.STOREFRONT_URL;
  try {
    return typeof value === "string" ? new URL(value.trim()).origin : null;
  } catch {
    return null;
  }
}

type PushAddresses = Record<PushAudience, string | null>;
export const pushAddresses = (env: AddressEnv): PushAddresses => ({ staff: pushAddress(env, "staff"), customer: pushAddress(env, "customer") });

/**
 * Only browsers that turned notifications on at the address in use. What a
 * store sends to one of an address it left behind shows that old address and
 * none of the message: nobody is signed in there any more. One that was turned
 * on at any other name of the store (`savePushSubscription`) is always sent to.
 */
const turnedOnAt = (address: string | null) => (address ? or(isNull(pushSubscriptions.origin), eq(pushSubscriptions.origin, address)) : undefined);

function ownerCondition(owner: PushOwner) {
  return owner.audience === "staff"
    ? and(eq(pushSubscriptions.audience, "staff"), eq(pushSubscriptions.userId, owner.userId))
    : and(eq(pushSubscriptions.audience, "customer"), eq(pushSubscriptions.customerId, owner.customerId));
}

function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `psb_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Saves a browser's subscription for its owner. The endpoint is unique: the
 * same browser subscribing again (or for another person, on a shared
 * computer) moves the row to this owner with fresh keys. Above
 * PUSH_SUBSCRIPTIONS_PER_OWNER the owner's oldest subscriptions go.
 * `page`: the origin of the page that asks, kept when it is the address in use.
 */
export async function savePushSubscription(db: Database, owner: PushOwner, input: PushSubscriptionInput, page?: { origin: string | undefined; env: AddressEnv }): Promise<{ id: string }> {
  const id = newId();
  const address = page ? pushAddress(page.env, owner.audience) : null;
  const origin = address !== null && page?.origin === address ? address : null;
  const ownerColumns = owner.audience === "staff"
    ? { audience: "staff" as const, userId: owner.userId, customerId: null }
    : { audience: "customer" as const, customerId: owner.customerId, userId: null };
  const [saved] = await db.insert(pushSubscriptions).values({
    id,
    ...ownerColumns,
    endpoint: input.endpoint,
    p256dh: input.keys.p256dh,
    auth: input.keys.auth,
    deviceLabel: input.deviceLabel ?? null,
    origin,
  }).onConflictDoUpdate({
    target: pushSubscriptions.endpoint,
    set: {
      ...ownerColumns,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      deviceLabel: input.deviceLabel ?? null,
      origin,
      failureCount: 0,
      updatedAt: sql`unixepoch()`,
    },
  }).returning({ id: pushSubscriptions.id });
  // Keep the newest few: one bounded delete by the owner's index.
  await db.delete(pushSubscriptions).where(and(
    ownerCondition(owner),
    sql`${pushSubscriptions.id} NOT IN (SELECT kept.id FROM ${pushSubscriptions} AS kept
      WHERE kept.audience = ${owner.audience}
        AND ${owner.audience === "staff" ? sql`kept.user_id = ${owner.userId}` : sql`kept.customer_id = ${owner.customerId}`}
      ORDER BY kept.updated_at DESC, kept.id DESC LIMIT ${PUSH_SUBSCRIPTIONS_PER_OWNER})`,
  ));
  return { id: saved?.id ?? id };
}

/** Removes the owner's subscription of this browser; true when there was one. */
export async function deletePushSubscription(db: Database, owner: PushOwner, endpoint: string): Promise<boolean> {
  const removed = await db.delete(pushSubscriptions)
    .where(and(ownerCondition(owner), eq(pushSubscriptions.endpoint, endpoint)))
    .returning({ id: pushSubscriptions.id });
  return removed.length > 0;
}

/** Whether the owner has subscribed this browser, and it is still sent to at `address` (the one in use). */
export async function hasPushSubscription(db: Database, owner: PushOwner, endpoint: string, address: string | null = null): Promise<boolean> {
  const rows = await db.select({ id: pushSubscriptions.id }).from(pushSubscriptions)
    .where(and(ownerCondition(owner), eq(pushSubscriptions.endpoint, endpoint), turnedOnAt(address))).limit(1);
  return rows.length > 0;
}

/** A staff member's browsers that are sent to at `address` (the dashboard's in use), newest first. */
export async function listStaffPushDevices(db: Database, userId: string, address: string | null = null): Promise<PushDevice[]> {
  const rows = await db.select({
    id: pushSubscriptions.id,
    deviceLabel: pushSubscriptions.deviceLabel,
    lastSuccessAt: pushSubscriptions.lastSuccessAt,
    createdAt: pushSubscriptions.createdAt,
    failureCount: pushSubscriptions.failureCount,
  }).from(pushSubscriptions)
    .where(and(ownerCondition({ audience: "staff", userId }), turnedOnAt(address)))
    .orderBy(sql`${pushSubscriptions.updatedAt} DESC`, asc(pushSubscriptions.id));
  return rows.map((row) => ({
    id: row.id,
    deviceLabel: row.deviceLabel,
    lastSuccessAt: row.lastSuccessAt === null ? null : new Date(Number(row.lastSuccessAt) * 1_000),
    createdAt: new Date(Number(row.createdAt) * 1_000),
    failureCount: Number(row.failureCount ?? 0),
  }));
}

/**
 * Sends a test notification to one of a staff member's own browsers and
 * keeps the subscription's delivery status true (as any send does). Null
 * when the device is not theirs (or no longer exists).
 */
export async function sendStaffTestPush(
  db: Database,
  sender: WebPushSender,
  userId: string,
  deviceId: string,
  notification: Pick<PushNotification, "title" | "body">,
): Promise<WebPushOutcome | null> {
  const [subscription] = await db.select({
    id: pushSubscriptions.id,
    endpoint: pushSubscriptions.endpoint,
    p256dh: pushSubscriptions.p256dh,
    auth: pushSubscriptions.auth,
    userId: pushSubscriptions.userId,
    customerId: pushSubscriptions.customerId,
  }).from(pushSubscriptions)
    .where(and(ownerCondition({ audience: "staff", userId }), eq(pushSubscriptions.id, deviceId), turnedOnAt(sender.addresses.staff)))
    .limit(1);
  if (!subscription) return null;
  // One tag: a second test replaces the first on the device instead of piling up.
  const payload = webPushPayload({ ...notification, tag: "scalius-test-push" });
  return deliverWebPush(db, sender, subscription, payload, { urgency: "high", staffRequirement: "self" });
}

/** Removes one of a staff member's own devices by id. */
export async function deleteStaffPushDevice(db: Database, userId: string, id: string): Promise<boolean> {
  const removed = await db.delete(pushSubscriptions)
    .where(and(ownerCondition({ audience: "staff", userId }), eq(pushSubscriptions.id, id)))
    .returning({ id: pushSubscriptions.id });
  return removed.length > 0;
}

/** Who a send goes to: every staff browser, some staff, or some buyers. */
export type PushTarget =
  | {
    audience: "staff";
    userIds?: readonly string[];
    requiredPermission: StaffPermissionRequirement;
    /** Frozen recipients of a conversation notification's first fanout. */
    staffAlertId?: string;
  }
  | { audience: "customer"; customerIds: readonly string[] };

/** The subscriptions a send goes to (at most PUSH_SUBSCRIPTIONS_PER_OWNER per owner), at the addresses in use. */
export async function readPushSubscriptions(db: Database, addresses: PushAddresses, target: PushTarget): Promise<StoredPushSubscription[]> {
  const inUse = turnedOnAt(addresses[target.audience]);
  const columns = {
    id: pushSubscriptions.id,
    endpoint: pushSubscriptions.endpoint,
    p256dh: pushSubscriptions.p256dh,
    auth: pushSubscriptions.auth,
    userId: pushSubscriptions.userId,
    customerId: pushSubscriptions.customerId,
  };
  const activeStaffOwner = target.audience === "staff"
    ? staffPermissionSql(pushSubscriptions.userId, target.requiredPermission)
    : undefined;
  const recordedRecipient = target.audience === "staff" && target.staffAlertId
    ? sql`${pushSubscriptions.userId} IN (SELECT user_id FROM staff_alert_inbox WHERE alert_id = ${target.staffAlertId})`
    : undefined;
  if (target.audience === "staff" && target.userIds === undefined) {
    return db.select(columns).from(pushSubscriptions).where(and(eq(pushSubscriptions.audience, "staff"), activeStaffOwner, recordedRecipient, inUse)).orderBy(asc(pushSubscriptions.id));
  }
  const owners = [...new Set(target.audience === "staff" ? target.userIds! : target.customerIds)];
  const found: StoredPushSubscription[] = [];
  for (let start = 0; start < owners.length; start += OWNER_CHUNK) {
    const chunk = owners.slice(start, start + OWNER_CHUNK);
    found.push(...await db.select(columns).from(pushSubscriptions).where(target.audience === "staff"
      ? and(eq(pushSubscriptions.audience, "staff"), activeStaffOwner, recordedRecipient, inUse, inArray(pushSubscriptions.userId, chunk))
      : and(eq(pushSubscriptions.audience, "customer"), inUse, inArray(pushSubscriptions.customerId, chunk))));
  }
  return found;
}

/** What a send needs: the VAPID keys and subject. Null when the Worker cannot sign (no master secret or https origin). */
export interface WebPushSender {
  vapid: VapidKeys;
  subject: string;
  addresses: PushAddresses;
  fetch?: typeof fetch;
}

/** The public VAPID key browsers subscribe with (base64url), or null without a master secret. */
export async function webPushPublicKey(env: { SCALIUS_SECRET?: unknown }): Promise<string | null> {
  const master = readMasterSecret(env as { SCALIUS_SECRET?: string });
  return master ? (await deriveVapidKeys(master)).publicKey : null;
}

/**
 * The sender for this Worker: VAPID keys derived from SCALIUS_SECRET, and the
 * dashboard's (else the store's) https origin as the VAPID subject push
 * services contact.
 */
export async function webPushSender(env: { SCALIUS_SECRET?: unknown; BETTER_AUTH_URL?: unknown; STOREFRONT_URL?: unknown }): Promise<WebPushSender | null> {
  const master = readMasterSecret(env as { SCALIUS_SECRET?: string });
  if (!master) return null;
  const addresses = pushAddresses(env);
  const subject = [addresses.staff, addresses.customer].find((address) => address?.startsWith("https://"));
  if (!subject) return null;
  return { vapid: await deriveVapidKeys(master), subject, addresses };
}

/** The message the service workers show (`title`, `body`, `url`, `tag`). */
export function webPushPayload(
  notification: PushNotification,
  recipient?: { audience: "staff" | "customer"; id: string },
  requires?: StaffPushRequirement,
): string {
  if (recipient?.audience === "staff" && !requires) throw new Error("Staff push requires a permission policy.");
  const payload = {
    title: notification.title,
    body: notification.body,
    ...(notification.url ? { url: notification.url } : {}),
    ...(notification.tag ? { tag: notification.tag } : {}),
  };
  // Older staff workers must not unwrap private content without checking current permissions.
  const encode = () => JSON.stringify(recipient?.audience === "staff"
    ? { v: 2, recipient, requires, content: payload }
    : recipient ? { recipient, notification: payload } : payload);
  const encoder = new TextEncoder();
  if (encoder.encode(encode()).length <= MAX_WEB_PUSH_PLAINTEXT) return encode();

  // Fit the body by encoded JSON bytes without splitting Unicode or changing its destination.
  const body = Array.from(payload.body);
  let low = 0;
  let high = body.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    payload.body = body.slice(0, middle).join("");
    if (encoder.encode(encode()).length <= MAX_WEB_PUSH_PLAINTEXT) low = middle;
    else high = middle - 1;
  }
  payload.body = body.slice(0, low).join("");
  const result = encode();
  if (encoder.encode(result).length > MAX_WEB_PUSH_PLAINTEXT) {
    throw new WebPushError("payload_too_large", "Push metadata is too large.");
  }
  return result;
}

/**
 * Sends one message to one subscription and keeps the table true: `gone`
 * deletes it, a success resets its failures, other failures remain diagnostic.
 * The outbox owns retries; a provider outage must not unsubscribe a browser.
 */
export async function deliverWebPush(
  db: Database,
  sender: WebPushSender,
  subscription: StoredPushSubscription,
  payload: string,
  options: { topic?: string; urgency?: "normal" | "high"; staffRequirement?: StaffPushRequirement } = {},
): Promise<WebPushOutcome> {
  if (subscription.userId && !subscription.customerId && !options.staffRequirement) {
    throw new Error("Staff push requires a permission policy.");
  }
  let outcome: WebPushOutcome;
  try {
    const recipient = subscription.userId && !subscription.customerId
      ? { audience: "staff" as const, id: subscription.userId }
      : subscription.customerId && !subscription.userId
        ? { audience: "customer" as const, id: subscription.customerId }
        : null;
    if (!recipient) throw new Error("Push recipient is unavailable.");
    const guardedPayload = webPushPayload(JSON.parse(payload) as PushNotification, recipient, options.staffRequirement);
    ({ outcome } = await sendWebPush({
      subscription: { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
      payload: guardedPayload,
      vapid: sender.vapid,
      subject: sender.subject,
      ...(options.topic ? { topic: options.topic } : {}),
      urgency: options.urgency ?? "normal",
      ...(sender.fetch ? { fetch: sender.fetch } : {}),
    }));
  } catch (error) {
    outcome = error instanceof WebPushError && error.code === "invalid_subscriber_key" ? "gone" : "retry";
  }
  if (outcome === "gone") {
    await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, subscription.id));
  } else if (outcome === "sent") {
    await db.update(pushSubscriptions)
      .set({ failureCount: 0, lastSuccessAt: sql`unixepoch()` })
      .where(eq(pushSubscriptions.id, subscription.id));
  } else {
    await db.update(pushSubscriptions)
      .set({ failureCount: sql`${pushSubscriptions.failureCount} + 1` })
      .where(eq(pushSubscriptions.id, subscription.id));
  }
  return outcome;
}

export interface WebPushSendResult {
  subscriptions: number;
  sent: number;
  removed: number;
  failed: number;
}

/** Sends one notification to every subscription of the target, four at a time (D1 allows six connections). */
export async function sendWebPushNotification(
  db: Database,
  sender: WebPushSender,
  target: PushTarget,
  notification: PushNotification,
): Promise<WebPushSendResult> {
  const subscriptions = await readPushSubscriptions(db, sender.addresses, target);
  const result: WebPushSendResult = { subscriptions: subscriptions.length, sent: 0, removed: 0, failed: 0 };
  const payload = webPushPayload(notification);
  for (let start = 0; start < subscriptions.length; start += 4) {
    const outcomes = await Promise.all(subscriptions.slice(start, start + 4).map((subscription) => deliverWebPush(db, sender, subscription, payload,
      target.audience === "staff" ? { staffRequirement: target.requiredPermission } : {})));
    for (const outcome of outcomes) {
      if (outcome === "sent") result.sent += 1;
      else if (outcome === "gone") result.removed += 1;
      else result.failed += 1;
    }
  }
  return result;
}

/** One send through the store's app push provider (the `push` port); not taken, it throws a `ProviderError`. */
export async function sendAppPush(appProviders: AppProviders | undefined, providerId: string, input: PushSendInput): Promise<PushSend> {
  const choice = await resolveAppProvider(appProviders, "push", providerId);
  if (!choice.provider) throw noSender(choice.issue, choice.unreadableKey);
  return choice.provider.send(input, {});
}

/**
 * The delivery port for one buyer (an app's `ctx.messaging.push`,
 * any core sender): the store's choice of push provider, Web Push by
 * default. Answers whether any browser (Web Push) or the app took it.
 */
export async function sendCustomerPush(
  db: Database,
  env: { SCALIUS_SECRET?: unknown; BETTER_AUTH_URL?: unknown; STOREFRONT_URL?: unknown },
  appProviders: AppProviders | undefined,
  input: { customerId: string; notification: PushNotification; idempotencyKey?: string },
): Promise<{ delivered: boolean }> {
  const { pushProvider } = await notificationsDocument.read(db);
  if (isQualifiedProviderId(pushProvider)) {
    return sendAppPush(appProviders, pushProvider, {
      audience: "customer",
      to: [input.customerId],
      notification: input.notification,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    }).then(() => ({ delivered: true }), () => ({ delivered: false }));
  }
  const sender = await webPushSender(env);
  if (!sender) return { delivered: false };
  const result = await sendWebPushNotification(db, sender, { audience: "customer", customerIds: [input.customerId] }, input.notification);
  return { delivered: result.sent > 0 };
}
