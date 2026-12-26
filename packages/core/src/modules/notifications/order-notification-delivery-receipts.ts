import { safeBatch, type Database } from "@scalius/database/client";
import { notificationDeliveryReceipts, type NotificationReceiptStatus } from "@scalius/database/schema";
import { and, eq, inArray, is, lte, or, SQL, sql } from "drizzle-orm";
import {
  type NotificationSubjectType,
  type OutboxNotificationType,
} from "./notification-types";
import { sha256Hex, sha256HexSync } from "@scalius/shared/hash";
import { insertSelectColumns } from "../../utils/json-row-set";

export type OrderNotificationDeliveryChannel = "email" | "sms" | "whatsapp" | "push";

export type OrderNotificationDeliveryReceiptStatus = NotificationReceiptStatus;

/**
 * One logical delivery (a channel to one recipient) of one outbox row. Order
 * notifications pass `orderId`; other subjects pass `subjectType`/`subjectId`.
 */
export interface OrderNotificationDeliveryTargetInput {
  outboxId: string;
  orderId?: string | null;
  subjectType?: NotificationSubjectType;
  subjectId?: string;
  notificationType: OutboxNotificationType;
  channel: OrderNotificationDeliveryChannel;
  provider: string;
  recipient: string;
  recipientMasked?: string | null;
  /**
   * The receipt key in place of the outbox row's own: deliveries of different
   * rows that share a key are one receipt, taken atomically by its unique
   * index, so only the first sends.
   */
  receiptKey?: string;
}

export interface OrderNotificationDeliveryTarget extends OrderNotificationDeliveryTargetInput {
  receiptKey: string;
  recipientHash: string;
  recipientMasked: string;
}

export interface OrderNotificationDeliveryReceiptClaim {
  id: string;
  receiptKey: string;
  claimId: string;
  attempts: number;
}

export interface OrderNotificationDeliveryReceiptResult {
  provider?: string;
  providerMessageId?: string | null;
  providerStatus?: string | null;
}

type DeliveryReceiptRow = typeof notificationDeliveryReceipts.$inferSelect;
type DeliveryReceiptInsert = typeof notificationDeliveryReceipts.$inferInsert;

/**
 * How long a claim holds before another drain may take it again. Every
 * provider call has a deadline (integrations/provider-fetch.ts, at most
 * 20 s), so one target's send ends well inside two minutes, or its invocation was cut
 * off and the retry should not wait longer than this.
 */
const PROCESSING_LEASE_SECONDS = 2 * 60;
const MAX_ERROR_LENGTH = 500;
const MAX_STATUS_LENGTH = 1000;
const TERMINAL_STATUSES = new Set<OrderNotificationDeliveryReceiptStatus>([
  "accepted",
  "delivered",
  "skipped",
]);

export async function createOrderNotificationDeliveryTarget(
  input: OrderNotificationDeliveryTargetInput,
): Promise<OrderNotificationDeliveryTarget> {
  const recipientHash = await hashNotificationRecipient(input.recipient);
  return {
    ...input,
    recipientHash,
    recipientMasked: input.recipientMasked ?? maskNotificationRecipient(input.recipient),
    receiptKey: input.receiptKey ?? buildOrderNotificationDeliveryReceiptKey({
      outboxId: input.outboxId,
      channel: input.channel,
      recipientHash,
    }),
  };
}

export function buildOrderNotificationDeliveryReceiptKey(options: {
  outboxId: string;
  channel: OrderNotificationDeliveryChannel;
  recipientHash: string;
}): string {
  return `${options.outboxId}:${options.channel}:${options.recipientHash}`;
}

/**
 * The provider's client reference for one send (20 alphanumerics, short enough
 * for a gateway's reference field): a digest of the whole outbox row, channel and recipient,
 * so a retried send keeps one reference and a second recipient or channel of
 * the same row never shares it. Cutting the joined ids instead would keep only
 * the outbox id.
 */
export function createProviderClientReference(target: Pick<OrderNotificationDeliveryTarget, "outboxId" | "channel" | "recipientHash">): string {
  return sha256HexSync(`${target.outboxId}\n${target.channel}\n${target.recipientHash}`).slice(0, 20);
}

export async function claimOrderNotificationDeliveryReceipt(
  db: Database,
  target: OrderNotificationDeliveryTarget,
): Promise<
  | { claimed: true; receipt: OrderNotificationDeliveryReceiptClaim }
  | { claimed: false; reason: "accepted" | "delivered" | "skipped" | "busy" | "missing" }
> {
  // One statement: a new target is inserted already claimed; an existing one
  // is claimed only while it is due (pending or failed past its backoff) or
  // its processing lease expired. An accepted, delivered or skipped receipt
  // never matches, so a target a provider took is never sent again.
  const claimId = createDeliveryReceiptClaimId();
  const rows = await db
    .insert(notificationDeliveryReceipts)
    .values({
      ...newReceiptValues(target),
      status: "processing",
      attempts: 1,
      claimId,
      claimExpiresAt: sql`unixepoch() + ${PROCESSING_LEASE_SECONDS}`,
      lastAttemptAt: sql`unixepoch()`,
    })
    .onConflictDoUpdate({
      target: notificationDeliveryReceipts.receiptKey,
      set: {
        status: "processing",
        provider: target.provider,
        recipientMasked: target.recipientMasked,
        claimId,
        claimExpiresAt: sql`unixepoch() + ${PROCESSING_LEASE_SECONDS}`,
        attempts: sql`${notificationDeliveryReceipts.attempts} + 1`,
        lastError: null,
        lastAttemptAt: sql`unixepoch()`,
        updatedAt: sql`unixepoch()`,
      },
      setWhere: claimableCondition(),
    })
    .returning({
      id: notificationDeliveryReceipts.id,
      receiptKey: notificationDeliveryReceipts.receiptKey,
      claimId: notificationDeliveryReceipts.claimId,
      attempts: notificationDeliveryReceipts.attempts,
    });

  const row = rows[0];
  if (row?.claimId) {
    return {
      claimed: true,
      receipt: {
        id: row.id,
        receiptKey: row.receiptKey,
        claimId: row.claimId,
        attempts: row.attempts,
      },
    };
  }

  return { claimed: false, reason: await unclaimedReason(db, target.receiptKey) };
}

/** Why a target could not be claimed: it is settled, another worker holds it, or it is gone. */
async function unclaimedReason(db: Database, receiptKey: string): Promise<"accepted" | "delivered" | "skipped" | "busy" | "missing"> {
  const existing = await selectDeliveryReceiptByKey(db, receiptKey);
  if (!existing) return "missing";
  if (TERMINAL_STATUSES.has(existing.status as OrderNotificationDeliveryReceiptStatus)) {
    return existing.status as "accepted" | "delivered" | "skipped";
  }
  return "busy";
}

/**
 * A target that will not be sent (no recipient, a paused provider, the
 * message turned off), recorded skipped in one statement under the same
 * claim rule as `claimOrderNotificationDeliveryReceipt`: a settled or busy
 * receipt is left as it is and its state returned.
 */
export async function recordSkippedOrderNotificationDeliveryReceipt(
  db: Database,
  target: OrderNotificationDeliveryTarget,
  reason: string,
  result: OrderNotificationDeliveryReceiptResult = {},
): Promise<
  | { recorded: true }
  | { recorded: false; reason: "accepted" | "delivered" | "skipped" | "busy" | "missing" }
> {
  const skipped = {
    status: "skipped" as const,
    provider: result.provider ?? target.provider,
    recipientMasked: target.recipientMasked,
    providerMessageId: result.providerMessageId ?? null,
    providerStatus: normalizeStatus(result.providerStatus ?? reason),
    claimId: null,
    claimExpiresAt: null,
    lastError: normalizeError(reason),
    lastAttemptAt: sql`unixepoch()`,
    skippedAt: sql`unixepoch()`,
    updatedAt: sql`unixepoch()`,
  };
  const rows = await db
    .insert(notificationDeliveryReceipts)
    .values({ ...newReceiptValues(target), ...skipped, attempts: 1 })
    .onConflictDoUpdate({
      target: notificationDeliveryReceipts.receiptKey,
      set: { ...skipped, attempts: sql`${notificationDeliveryReceipts.attempts} + 1` },
      setWhere: claimableCondition(),
    })
    .returning({ id: notificationDeliveryReceipts.id });
  if (rows[0]) return { recorded: true };
  return { recorded: false, reason: await unclaimedReason(db, target.receiptKey) };
}

/** A receipt a worker may take: due (pending, or failed past its backoff), or processing past its lease. */
function claimableCondition() {
  return or(
    and(
      inArray(notificationDeliveryReceipts.status, ["pending", "failed"]),
      lte(notificationDeliveryReceipts.nextAttemptAt, sql`unixepoch()`),
    ),
    and(
      eq(notificationDeliveryReceipts.status, "processing"),
      lte(notificationDeliveryReceipts.claimExpiresAt, sql`unixepoch()`),
    ),
  );
}

export async function markOrderNotificationDeliveryReceiptAccepted(
  db: Database,
  receipt: OrderNotificationDeliveryReceiptClaim,
  result: OrderNotificationDeliveryReceiptResult = {},
): Promise<void> {
  await db
    .update(notificationDeliveryReceipts)
    .set({
      status: "accepted",
      provider: result.provider ?? undefined,
      providerMessageId: result.providerMessageId ?? null,
      providerStatus: result.providerStatus ?? "accepted",
      claimId: null,
      claimExpiresAt: null,
      lastError: null,
      acceptedAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    })
    .where(and(
      eq(notificationDeliveryReceipts.id, receipt.id),
      eq(notificationDeliveryReceipts.claimId, receipt.claimId),
    ));
}

export async function markOrderNotificationDeliveryReceiptSkipped(
  db: Database,
  receipt: OrderNotificationDeliveryReceiptClaim,
  reason: string,
  result: OrderNotificationDeliveryReceiptResult = {},
): Promise<void> {
  await db
    .update(notificationDeliveryReceipts)
    .set({
      status: "skipped",
      provider: result.provider ?? undefined,
      providerMessageId: result.providerMessageId ?? null,
      providerStatus: normalizeStatus(result.providerStatus ?? reason),
      claimId: null,
      claimExpiresAt: null,
      lastError: normalizeError(reason),
      skippedAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    })
    .where(and(
      eq(notificationDeliveryReceipts.id, receipt.id),
      eq(notificationDeliveryReceipts.claimId, receipt.claimId),
    ));
}

export async function markOrderNotificationDeliveryReceiptFailed(
  db: Database,
  receipt: OrderNotificationDeliveryReceiptClaim,
  error: unknown,
  result: OrderNotificationDeliveryReceiptResult = {},
): Promise<void> {
  await db
    .update(notificationDeliveryReceipts)
    .set({
      status: "failed",
      provider: result.provider ?? undefined,
      providerMessageId: result.providerMessageId ?? null,
      providerStatus: normalizeStatus(result.providerStatus),
      claimId: null,
      claimExpiresAt: null,
      lastError: normalizeError(error),
      nextAttemptAt: sql`unixepoch() + ${getRetryDelaySeconds(receipt.attempts)}`,
      failedAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    })
    .where(and(
      eq(notificationDeliveryReceipts.id, receipt.id),
      eq(notificationDeliveryReceipts.claimId, receipt.claimId),
    ));
}

/** The provider refused the store, not this message: the target is due again whenever its row is, no attempt used. */
export async function returnOrderNotificationDeliveryReceipt(
  db: Database,
  receipt: OrderNotificationDeliveryReceiptClaim,
  reason: string,
): Promise<void> {
  await db
    .update(notificationDeliveryReceipts)
    .set({
      status: "pending",
      attempts: sql`CASE WHEN ${notificationDeliveryReceipts.attempts} > 0 THEN ${notificationDeliveryReceipts.attempts} - 1 ELSE 0 END`,
      claimId: null,
      claimExpiresAt: null,
      lastError: normalizeError(reason),
      nextAttemptAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    })
    .where(and(
      eq(notificationDeliveryReceipts.id, receipt.id),
      eq(notificationDeliveryReceipts.claimId, receipt.claimId),
    ));
}

/**
 * Ends a message on these channels where it did not go: its open targets are
 * skipped with the reason, and a channel nothing was tried on gets one skipped
 * record. What a provider took keeps its record.
 */
export async function skipUnsentNotificationDeliveries(
  db: Database,
  message: Pick<OrderNotificationDeliveryTargetInput, "outboxId" | "orderId" | "subjectType" | "subjectId" | "notificationType">,
  channels: readonly OrderNotificationDeliveryChannel[],
  reason: string,
): Promise<void> {
  const skipped = { status: "skipped" as const, providerStatus: reason, lastError: reason, claimId: null, claimExpiresAt: null, skippedAt: sql`unixepoch()`, updatedAt: sql`unixepoch()` };
  const targets = await Promise.all(channels.map((channel) => createOrderNotificationDeliveryTarget({
    ...message, channel, provider: channel, recipient: `not-sent:${message.outboxId}`, recipientMasked: "not-sent",
  })));
  const records = targets.map((target) => {
    const given = Object.fromEntries(Object.entries({ ...newReceiptValues(target), ...skipped }).map(([key, value]) => [key, is(value, SQL) ? value : sql`${value}`]));
    return db.insert(notificationDeliveryReceipts)
      .select(sql`SELECT ${insertSelectColumns(notificationDeliveryReceipts, given)} WHERE NOT EXISTS (
        SELECT 1 FROM ${notificationDeliveryReceipts} AS tried WHERE tried.outbox_id = ${message.outboxId} AND tried.channel = ${target.channel})`)
      .onConflictDoNothing();
  });
  await safeBatch(db, [
    db.update(notificationDeliveryReceipts).set(skipped).where(and(
      eq(notificationDeliveryReceipts.outboxId, message.outboxId),
      inArray(notificationDeliveryReceipts.channel, [...channels]),
      inArray(notificationDeliveryReceipts.status, ["pending", "failed"]),
    )),
    ...records,
  ]);
}

/** Lets every target of a row that failed be tried again now. */
export function resetRetryableNotificationDeliveryReceipts(db: Database, outboxId: string) {
  return db
    .update(notificationDeliveryReceipts)
    .set({
      nextAttemptAt: sql`unixepoch()`,
      claimId: null,
      claimExpiresAt: null,
      updatedAt: sql`unixepoch()`,
    })
    .where(and(
      eq(notificationDeliveryReceipts.outboxId, outboxId),
      inArray(notificationDeliveryReceipts.status, ["pending", "failed"]),
    ));
}

/** The state of a target a provider already took or that was skipped, else null. */
export async function settledOrderNotificationDelivery(db: Database, receiptKey: string): Promise<"accepted" | "delivered" | "skipped" | null> {
  const reason = await unclaimedReason(db, receiptKey);
  return reason === "busy" || reason === "missing" ? null : reason;
}

function newReceiptValues(target: OrderNotificationDeliveryTarget): DeliveryReceiptInsert {
  const now = Math.floor(Date.now() / 1000);
  const dueNow = Math.max(0, now - 1);
  return {
    id: createDeliveryReceiptId(),
    receiptKey: target.receiptKey,
    outboxId: target.outboxId,
    ...receiptSubject(target),
    notificationType: target.notificationType,
    channel: target.channel,
    provider: target.provider,
    recipientHash: target.recipientHash,
    recipientMasked: target.recipientMasked,
    status: "pending",
    attempts: 0,
    nextAttemptAt: dueNow,
    createdAt: now,
    updatedAt: now,
  };
}

function receiptSubject(target: OrderNotificationDeliveryTarget): {
  subjectType: NotificationSubjectType;
  subjectId: string;
  orderId: string | null;
} {
  const subjectType = target.subjectType ?? "order";
  const subjectId = target.subjectId ?? target.orderId ?? "";
  if (!subjectId) throw new Error("Notification delivery receipts need a subject");
  return {
    subjectType,
    subjectId,
    orderId: subjectType === "order" ? subjectId : target.orderId ?? null,
  };
}

async function selectDeliveryReceiptByKey(
  db: Database,
  receiptKey: string,
): Promise<DeliveryReceiptRow | undefined> {
  return await db
    .select()
    .from(notificationDeliveryReceipts)
    .where(eq(notificationDeliveryReceipts.receiptKey, receiptKey))
    .get();
}

export async function hashNotificationRecipient(recipient: string): Promise<string> {
  return sha256Hex(recipient.trim().toLowerCase());
}

function maskNotificationRecipient(recipient: string): string {
  const trimmed = recipient.trim();
  if (!trimmed) return "missing";

  if (trimmed.includes("@")) {
    const [local = "", domain = ""] = trimmed.split("@");
    const first = local.slice(0, 1) || "*";
    return `${first}***@${domain}`;
  }

  if (trimmed.length <= 4) {
    return "****";
  }

  return `***${trimmed.slice(-4)}`;
}

function createDeliveryReceiptId(): string {
  return `ond_${createRandomId()}`;
}

function createDeliveryReceiptClaimId(): string {
  return `ondc_${createRandomId()}`;
}

function createRandomId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

function normalizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, MAX_ERROR_LENGTH);
}

function normalizeStatus(value: string | null | undefined): string | null {
  if (value == null) return null;
  return String(value).slice(0, MAX_STATUS_LENGTH);
}

function getRetryDelaySeconds(attempts: number): number {
  const normalizedAttempts = Math.max(1, Math.min(attempts, 8));
  return Math.min(60 * 60, 60 * 2 ** (normalizedAttempts - 1));
}
