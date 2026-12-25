// Messages that wait for a blocked channel (notification-provider-health.ts).
// Their rows sit in the outbox with no next attempt and cost nothing while
// they wait. This file makes them due once the block ends, at the drain's own
// pace, and decides what is still worth sending then.

import type { Database } from "@scalius/database/client";
import { giftCards, notificationDeliveryReceipts, notificationOutbox, orders, refundAttempts } from "@scalius/database/schema";
import { timeZoneOffsetSeconds } from "@scalius/shared/commerce-time";
import { and, asc, eq, gte, inArray, lt, not, sql, type SQL } from "drizzle-orm";
import {
    heldFor,
    heldNotifications,
    parseNotificationPayload,
    releaseHeldNotifications,
    type ClaimedNotificationOutbox,
} from "./notification-outbox";
import { listNotificationProviderBlocks, PROVIDER_TRIAL_AFTER_SECONDS } from "./notification-provider-health";
import { skipOpenOrderNotificationDeliveryReceipts, type OrderNotificationDeliveryChannel } from "./order-notification-delivery-receipts";
import { recordSkippedDelivery } from "./notifications.service";
import type { OrderNotificationType, OutboxNotificationType } from "./notification-types";
import { inJsonArray } from "../../utils/in-json-array";
import { claimSystemKv } from "../../utils/system-kv";

/** How long a message may wait for its channel. */
export const HELD_NOTIFICATION_MAX_DAYS = 7;
/** Bought goods arrive by message, so they wait longer and go out at any hour. */
const BOUGHT_GOODS: readonly OutboxNotificationType[] = ["order_digital_delivered", "gift_card_issued", "gift_card_sent"];
export const HELD_GOODS_MAX_DAYS = 30;
/** Goods one notice counts; more wait for the next day's. */
const GOODS_PER_NOTICE = 500;
/** No message that waited goes out between these hours of the store's day. */
const NIGHT = { from: 22, until: 8 };

/** An order's messages in the order its story goes: a later one makes an earlier one untrue. */
const ORDER_PROGRESS = [
    "order_created", "order_confirmed", "order_processing", "order_shipped", "order_ready_for_pickup",
    "order_delivered", "order_completed", "order_cancelled", "order_returned",
] as const satisfies readonly OrderNotificationType[];
const ORDER_ENDED: readonly OutboxNotificationType[] = ["order_cancelled", "order_returned"];
/** The same for one refund, return or request of an order (`sameMatter`). */
const REPLACED_BY: Partial<Record<OutboxNotificationType, readonly OrderNotificationType[]>> = {
    refund_processing: ["refund_failed", "order_partially_refunded", "order_refunded"],
    refund_failed: ["order_partially_refunded", "order_refunded"],
    return_approved: ["return_received"],
    support_request_submitted: ["support_request_status_updated"],
};

type HeldClaim = Pick<ClaimedNotificationOutbox, "outboxId" | "dedupeKey" | "subjectType" | "subjectId" | "notificationType" | "createdAt" | "held">;

export interface HeldNotificationVerdict {
    reason: "held_too_long" | "no_longer_true";
    /** The channels it waited for and is not sent on any more. */
    channels: string[];
    /** Let go only there, because a later message took its place; on its other channels it still goes. */
    onlyThere: boolean;
}

/** Why a message that waited is not worth sending any more, or null when it still is. */
export async function heldNotificationVerdict(db: Database, claim: HeldClaim, now = Math.floor(Date.now() / 1000)): Promise<HeldNotificationVerdict | null> {
    if (!claim.held) return null;
    const { channels, since } = claim.held;
    const type = claim.notificationType;
    const goods = BOUGHT_GOODS.includes(type);
    if (since < now - (goods ? HELD_GOODS_MAX_DAYS : HELD_NOTIFICATION_MAX_DAYS) * 86_400) return { reason: "held_too_long", channels, onlyThere: false };
    if (goods || claim.subjectType !== "order") return null;

    const progress = (ORDER_PROGRESS as readonly OutboxNotificationType[]).includes(type);
    if ((progress || type === "order_updated") && !ORDER_ENDED.includes(type)) {
        const order = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, claim.subjectId)).get();
        if (order?.status === "cancelled" || order?.status === "returned") return { reason: "no_longer_true", channels, onlyThere: false };
    }
    const replaced = await replacedOn(db, claim);
    const gone = channels.filter((channel) => replaced.has(channel));
    return gone.length > 0 ? { reason: "no_longer_true", channels: gone, onlyThere: true } : null;
}

/** The channels on which a later message about the same matter reached the buyer, or waits as this one does. */
async function replacedOn(db: Database, claim: HeldClaim): Promise<Set<string>> {
    const channels = new Set<string>();
    const step = ORDER_PROGRESS.findIndex((type) => type === claim.notificationType);
    const later = step >= 0 ? ORDER_PROGRESS.slice(step + 1) : REPLACED_BY[claim.notificationType] ?? [];
    if (later.length === 0) return channels;
    const rows = await db.select({
        type: notificationOutbox.notificationType,
        dedupeKey: notificationOutbox.dedupeKey,
        status: notificationOutbox.status,
        payload: notificationOutbox.payload,
        reached: notificationDeliveryReceipts.channel,
    }).from(notificationOutbox)
        .leftJoin(notificationDeliveryReceipts, and(
            eq(notificationDeliveryReceipts.outboxId, notificationOutbox.id),
            inArray(notificationDeliveryReceipts.status, ["accepted", "delivered"]),
            // Staff copies: their email, and the pushes only staff devices take while an app sends the buyer's.
            sql`COALESCE(${notificationDeliveryReceipts.recipientMasked}, '') NOT LIKE 'staff %'`,
            sql`${notificationDeliveryReceipts.provider} NOT IN ('webpush', 'fcm')`,
        ))
        .where(and(
            eq(notificationOutbox.orderId, claim.subjectId),
            inArray(notificationOutbox.notificationType, [...later]),
            gte(notificationOutbox.createdAt, claim.createdAt),
        ));
    for (const row of rows) {
        if (step < 0 && !(await sameMatter(db, claim, row))) continue;
        if (row.reached) channels.add(row.reached);
        if (row.status === "sent" || row.status === "dead_lettered") continue;
        for (const channel of parseNotificationPayload(row.payload, row.type).held ?? []) channels.add(channel);
    }
    return channels;
}

/** Whether both messages are about the same refund, return or request: their keys share all but the last part, its state. */
async function sameMatter(db: Database, claim: HeldClaim, later: { type: string; dedupeKey: string }): Promise<boolean> {
    // A full refund settles every earlier one of the order.
    if (later.type === "order_refunded") return true;
    const matter = (key: string) => key.slice(0, key.lastIndexOf(":"));
    if (matter(claim.dedupeKey) === matter(later.dedupeKey)) return true;
    // A finished refund's key names its attempts (`refund-reconcile:<order>:<ids>:partial`), an open one's the group they are in.
    const group = `refund:${claim.subjectId}:`;
    const finished = `refund-reconcile:${claim.subjectId}:`;
    if (!claim.dedupeKey.startsWith(group) || !later.dedupeKey.startsWith(finished)) return false;
    const attempts = matter(later.dedupeKey).slice(finished.length).split(",");
    const shared = await db.select({ id: refundAttempts.id }).from(refundAttempts)
        .where(and(eq(refundAttempts.refundGroupId, matter(claim.dedupeKey).slice(group.length)), inArray(refundAttempts.id, attempts.slice(0, 50))))
        .limit(1).get();
    return shared !== undefined;
}

/** Records on each channel the message is let go on why it was not sent there; one it did reach keeps that record. */
export async function recordHeldNotificationNotSent(db: Database, claim: ClaimedNotificationOutbox, { reason, channels }: HeldNotificationVerdict): Promise<void> {
    const reached = await db.select({ channel: notificationDeliveryReceipts.channel }).from(notificationDeliveryReceipts).where(and(
        eq(notificationDeliveryReceipts.outboxId, claim.outboxId),
        inArray(notificationDeliveryReceipts.status, ["accepted", "delivered"]),
    ));
    const orderId = claim.subjectType === "gift_card"
        ? (await db.select({ orderId: giftCards.sourceOrderId }).from(giftCards).where(eq(giftCards.id, claim.subjectId)).get())?.orderId ?? null
        : undefined;
    for (const channel of channels) {
        if (await skipOpenOrderNotificationDeliveryReceipts(db, claim.outboxId, channel, reason) > 0) continue;
        if (reached.some((receipt) => receipt.channel === channel)) continue;
        await recordSkippedDelivery({
            db,
            outboxId: claim.outboxId,
            subjectType: claim.subjectType,
            subjectId: claim.subjectId,
            orderId,
            notificationType: claim.notificationType,
            channel: channel as OrderNotificationDeliveryChannel,
            provider: channel,
            recipient: `held:${claim.subjectId}`,
            recipientMasked: "held",
            reason,
        });
    }
}

export interface GoodsGivenUp {
    messages: number;
    orders: { id: string; orderNumber: number | null }[];
}

/** Lets the goods past their last date go, once a day, and answers whose they were. */
async function giveUpGoods(db: Database, expired: SQL, now: number): Promise<GoodsGivenUp | null> {
    const rows = await db.select({ id: notificationOutbox.id, orderId: orders.id, orderNumber: orders.orderNumber })
        .from(notificationOutbox)
        .leftJoin(giftCards, and(eq(notificationOutbox.subjectType, "gift_card"), eq(giftCards.id, notificationOutbox.subjectId)))
        .leftJoin(orders, eq(orders.id, sql`COALESCE(${notificationOutbox.orderId}, ${giftCards.sourceOrderId})`))
        .where(expired).orderBy(asc(notificationOutbox.createdAt)).limit(GOODS_PER_NOTICE);
    if (rows.length === 0 || !(await claimSystemKv(db, "notice:goods-not-sent", new Date(now * 1000).toISOString().slice(0, 10)))) return null;
    await releaseHeldNotifications(db, inJsonArray(notificationOutbox.id, rows.map((row) => row.id)));
    const named = new Map(rows.flatMap((row) => (row.orderId ? [[row.orderId, { id: row.orderId, orderNumber: row.orderNumber }] as const] : [])));
    return { messages: rows.length, orders: [...named.values()] };
}

function isNight(timeZone: string, now: number): boolean {
    const hour = Math.floor((now + timeZoneOffsetSeconds(timeZone, now)) / 3_600) % 24;
    return hour >= NIGHT.from || hour < NIGHT.until;
}

/**
 * Makes waiting rows due, for the drain that runs right after (one index
 * probe on a store with none). A channel whose block is over gives its oldest
 * rows, as many as that drain sends; one whose block is old enough for a
 * trial gives one, so a quiet store tries again without a new message. At
 * night only bought goods go. Rows past their last date go too, and the
 * sender records why they were not sent: goods once a day, all together, so
 * that staff hear of them in one notice (`goodsGivenUp`).
 */
export async function sweepHeldNotifications(
    db: Database,
    { limit, timeZone, now = Math.floor(Date.now() / 1000) }: { limit: number; timeZone: string; now?: number },
): Promise<{ released: number; goodsGivenUp: GoodsGivenUp | null }> {
    const [waiting] = await db.select({ id: notificationOutbox.id }).from(notificationOutbox).where(heldNotifications()).limit(1);
    if (!waiting) return { released: 0, goodsGivenUp: null };
    const goods = inArray(notificationOutbox.notificationType, [...BOUGHT_GOODS]);
    const night = isNight(timeZone, now);
    const goodsUntil = now - HELD_GOODS_MAX_DAYS * 86_400;
    const allowed = and(gte(notificationOutbox.heldAt, goodsUntil), night ? goods : undefined);
    const release = async (where: SQL | undefined, most: number) => (await releaseHeldNotifications(db, inArray(
        notificationOutbox.id,
        db.select({ id: notificationOutbox.id }).from(notificationOutbox).where(where).orderBy(asc(notificationOutbox.createdAt)).limit(most),
    )).returning({ id: notificationOutbox.id })).length;

    const goodsGivenUp = night ? null : await giveUpGoods(db, and(heldNotifications(), goods, lt(notificationOutbox.heldAt, goodsUntil))!, now);
    let released = await release(and(heldNotifications(), lt(notificationOutbox.heldAt, now - HELD_NOTIFICATION_MAX_DAYS * 86_400), not(goods)), limit);
    const blocks = await listNotificationProviderBlocks(db);
    for (const channel of ["email", "sms", "whatsapp", "push"]) {
        const standing = blocks.filter((block) => block.channel === channel);
        if (standing.some((block) => block.blockedAt > now - PROVIDER_TRIAL_AFTER_SECONDS)) continue;
        const most = standing.length > 0 ? 1 : limit - released;
        if (most > 0) released += await release(and(heldFor(channel), allowed), most);
    }
    return { released, goodsGivenUp };
}
