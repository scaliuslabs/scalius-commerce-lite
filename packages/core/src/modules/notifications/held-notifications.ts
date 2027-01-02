// Messages that wait for a blocked channel (notification-provider-health.ts).
// Their rows sit in the outbox with no next attempt and cost nothing while
// they wait. This file makes them due once the block ends, at the drain's own
// pace, and lets go of what waited too long. Whether one is still true is
// judged when it is sent, as for every message (message-truth.ts).

import type { Database } from "@scalius/database/client";
import { giftCards, notificationOutbox, orders } from "@scalius/database/schema";
import { timeZoneOffsetSeconds } from "@scalius/shared/commerce-time";
import { and, asc, eq, gte, inArray, lt, not, sql, type SQL } from "drizzle-orm";
import {
    heldFor,
    heldNotifications,
    releaseHeldNotifications,
    type ClaimedNotificationOutbox,
} from "./notification-outbox";
import { blockOpensAt, EMAIL_PAUSE, listNotificationProviderBlocks } from "./notification-provider-health";
import { skipUnsentNotificationDeliveries, type OrderNotificationDeliveryChannel } from "./order-notification-delivery-receipts";
import { BOUGHT_GOODS_NOTIFICATION_TYPES, type OutboxNotificationType } from "./notification-types";
import { inJsonArray } from "../../utils/in-json-array";
import { claimSystemKv } from "../../utils/system-kv";

/** How long a message may wait for its channel. */
export const HELD_NOTIFICATION_MAX_DAYS = 7;
/** Bought goods arrive by message, so they wait longer and go out at any hour. */
const BOUGHT_GOODS: readonly OutboxNotificationType[] = BOUGHT_GOODS_NOTIFICATION_TYPES;
const HELD_GOODS_MAX_DAYS = 30;
/** Goods one notice counts; more wait for the next day's. */
const GOODS_PER_NOTICE = 500;
/** No message that waited goes out between these hours of the store's day. */
const NIGHT = { from: 22, until: 8 };

/** Whether a message waited so long for its channel that it is not worth sending any more. */
export function heldTooLong({ held, notificationType }: Pick<ClaimedNotificationOutbox, "held" | "notificationType">, now = Math.floor(Date.now() / 1000)): boolean {
    const days = BOUGHT_GOODS.includes(notificationType) ? HELD_GOODS_MAX_DAYS : HELD_NOTIFICATION_MAX_DAYS;
    return held !== null && held.since < now - days * 86_400;
}

/** Records on each channel the message waited for that it was let go; one it did reach keeps that record. */
export async function recordHeldTooLong(db: Database, claim: ClaimedNotificationOutbox): Promise<void> {
    const orderId = claim.subjectType === "gift_card"
        ? (await db.select({ orderId: giftCards.sourceOrderId }).from(giftCards).where(eq(giftCards.id, claim.subjectId)).get())?.orderId ?? null
        : undefined;
    await skipUnsentNotificationDeliveries(db, { ...claim, orderId }, (claim.held?.channels ?? []) as OrderNotificationDeliveryChannel[], "held_too_long");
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
    // No marketing waits here: an app that sends it keeps it until then.
    const blocks = (await listNotificationProviderBlocks(db)).filter((block) => block.channel !== "email" || block.provider !== EMAIL_PAUSE.marketing);
    for (const channel of ["email", "sms", "whatsapp", "push"]) {
        const standing = blocks.filter((block) => block.channel === channel);
        if (standing.some((block) => blockOpensAt(block) > now)) continue;
        const most = standing.length > 0 ? 1 : limit - released;
        if (most > 0) released += await release(and(heldFor(channel), allowed), most);
    }
    return { released, goodsGivenUp };
}
