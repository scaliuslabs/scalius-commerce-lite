// Messages that wait for a blocked channel (notification-provider-health.ts).
// Their rows sit in the outbox with no next attempt, cost nothing while they
// wait, and become due when the block ends. This file decides what is still
// worth sending then, and keeps a row from waiting for a block that is gone.

import type { Database } from "@scalius/database/client";
import { notificationOutbox, orders } from "@scalius/database/schema";
import { and, asc, eq, gte, inArray, lt, notInArray, sql } from "drizzle-orm";
import {
    heldFor,
    heldNotifications,
    releaseHeldNotifications,
    type ClaimedNotificationOutbox,
} from "./notification-outbox";
import { listNotificationProviderBlocks, PROVIDER_TRIAL_AFTER_SECONDS } from "./notification-provider-health";
import { skipOpenOrderNotificationDeliveryReceipts, type OrderNotificationDeliveryChannel } from "./order-notification-delivery-receipts";
import { recordSkippedDelivery } from "./notifications.service";
import type { OrderNotificationType, OutboxNotificationType } from "./notification-types";

/** How long a message may wait for its channel, except what the buyer paid to receive. */
export const HELD_NOTIFICATION_MAX_DAYS = 7;
/** Bought goods arrive by message: they wait as long as it takes. */
const SENT_HOWEVER_LATE: readonly OutboxNotificationType[] = ["order_digital_delivered", "gift_card_issued", "gift_card_sent"];
/** Rows past the limit one sweep hands back to the sender, which records why they were not sent. */
const EXPIRED_PER_SWEEP = 50;

/** An order's messages in the order its story goes: a later one makes an earlier one untrue. */
const ORDER_PROGRESS = [
    "order_created", "order_confirmed", "order_processing", "order_shipped", "order_ready_for_pickup",
    "order_delivered", "order_completed", "order_cancelled", "order_returned",
] as const satisfies readonly OrderNotificationType[];
const ORDER_ENDED = ["order_cancelled", "order_returned"] as const;
const REPLACED_BY: Partial<Record<OutboxNotificationType, readonly OrderNotificationType[]>> = {
    refund_processing: ["refund_failed", "order_partially_refunded", "order_refunded"],
    refund_failed: ["order_partially_refunded", "order_refunded"],
    return_approved: ["return_received"],
    support_request_submitted: ["support_request_status_updated"],
};

export type HeldNotificationVerdict = "held_too_long" | "no_longer_true";

/** Why a message that waited is not worth sending any more, or null when it still is. */
export async function heldNotificationVerdict(
    db: Database,
    claim: Pick<ClaimedNotificationOutbox, "subjectType" | "subjectId" | "notificationType" | "createdAt" | "held">,
    now = Math.floor(Date.now() / 1000),
): Promise<HeldNotificationVerdict | null> {
    const type = claim.notificationType;
    if (!claim.held || SENT_HOWEVER_LATE.includes(type)) return null;
    if (claim.held.since < now - HELD_NOTIFICATION_MAX_DAYS * 86_400) return "held_too_long";
    if (claim.subjectType !== "order") return null;

    const step = ORDER_PROGRESS.findIndex((message) => message === type);
    const later = step >= 0 ? ORDER_PROGRESS.slice(step + 1) : REPLACED_BY[type] ?? [];
    const [order] = await db.select({
        status: orders.status,
        replaced: sql<number>`EXISTS (SELECT 1 FROM ${notificationOutbox} WHERE ${and(
            eq(notificationOutbox.orderId, claim.subjectId),
            later.length > 0 ? inArray(notificationOutbox.notificationType, [...later]) : sql`1 = 0`,
            gte(notificationOutbox.createdAt, claim.createdAt),
        )})`.as("replaced"),
    }).from(orders).where(eq(orders.id, claim.subjectId)).limit(1);
    if (!order) return null;
    const ended = order.status === "cancelled" || order.status === "returned";
    const announcesAnEnd = (ORDER_ENDED as readonly string[]).includes(type);
    const aboutProgress = step >= 0 || type === "order_updated";
    return Number(order.replaced) === 1 || (ended && aboutProgress && !announcesAnEnd) ? "no_longer_true" : null;
}

/** Records on each channel the message waited for why it was not sent. */
export async function recordHeldNotificationNotSent(db: Database, claim: ClaimedNotificationOutbox, reason: HeldNotificationVerdict): Promise<void> {
    for (const channel of claim.held?.channels ?? []) {
        if (await skipOpenOrderNotificationDeliveryReceipts(db, claim.outboxId, channel, reason) > 0) continue;
        await recordSkippedDelivery({
            db,
            outboxId: claim.outboxId,
            subjectType: claim.subjectType,
            subjectId: claim.subjectId,
            notificationType: claim.notificationType,
            channel: channel as OrderNotificationDeliveryChannel,
            provider: channel,
            recipient: `held:${claim.subjectId}`,
            recipientMasked: "held",
            reason,
        });
    }
}

/**
 * The sweep over waiting rows (one index probe on a store with none). For a
 * channel whose block is old enough for a trial it makes the oldest row due,
 * so a quiet store tries again without a new message; for a channel with no
 * block (it ended while a row was being put to wait) all of them; and rows
 * past the limit, so the sender records why they were not sent.
 */
export async function sweepHeldNotifications(db: Database, now = Math.floor(Date.now() / 1000)): Promise<number> {
    const [waiting] = await db.select({ id: notificationOutbox.id }).from(notificationOutbox).where(heldNotifications()).limit(1);
    if (!waiting) return 0;
    const blocks = await listNotificationProviderBlocks(db);
    let released = 0;
    for (const channel of ["email", "sms", "whatsapp", "push"]) {
        const standing = blocks.filter((block) => block.channel === channel);
        if (standing.some((block) => block.blockedAt > now - PROVIDER_TRIAL_AFTER_SECONDS)) continue;
        const which = standing.length === 0
            ? heldFor(channel)
            : inArray(notificationOutbox.id, db.select({ id: notificationOutbox.id }).from(notificationOutbox)
                .where(heldFor(channel)).orderBy(asc(notificationOutbox.createdAt)).limit(1));
        released += (await releaseHeldNotifications(db, which).returning({ id: notificationOutbox.id })).length;
    }
    const expired = db.select({ id: notificationOutbox.id }).from(notificationOutbox).where(and(
        heldNotifications(),
        lt(notificationOutbox.heldAt, now - HELD_NOTIFICATION_MAX_DAYS * 86_400),
        notInArray(notificationOutbox.notificationType, [...SENT_HOWEVER_LATE]),
    )).limit(EXPIRED_PER_SWEEP);
    released += (await releaseHeldNotifications(db, inArray(notificationOutbox.id, expired)).returning({ id: notificationOutbox.id })).length;
    return released;
}
