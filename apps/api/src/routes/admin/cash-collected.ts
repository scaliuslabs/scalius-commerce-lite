import type { Database } from "@scalius/database/client";
import { autoFulfilAfterResponse } from "../../background/auto-fulfil";
import { notificationSender } from "../../background/notification-sender";

/**
 * What follows collected cash once its write has committed, for one order or
 * many: the cash settles each, so its automatic lines are handed over, and the
 * messages the writes queued go.
 */
export async function afterCashCollected(
    c: Parameters<typeof notificationSender>[0] & Parameters<typeof autoFulfilAfterResponse>[0],
    db: Database,
    orderIds: readonly string[],
    outboxIds: readonly string[],
): Promise<void> {
    for (const orderId of orderIds) await autoFulfilAfterResponse(c, db, orderId, "orders-cod-action");
    if (outboxIds.length > 0) await notificationSender(c)(outboxIds);
}
