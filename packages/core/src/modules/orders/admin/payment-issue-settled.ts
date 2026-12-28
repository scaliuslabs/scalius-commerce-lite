// "Payment needs attention" ends with a person: a provider's update the store
// could not apply on its own stays listed until staff, who checked it with the
// provider, settle it with a reason. No money moves here: the reason and who
// gave it stay on the timeline (`payment_issue_settled`).
import { and, eq, sql } from "drizzle-orm";
import { orderEvents, webhookEvents } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { NotFoundError, ValidationError } from "@scalius/core/errors";
import { webhookEventMove } from "../../payments";
import { buildOrderEventInsert, orderEventIdForRequest } from "../timeline";
import { unappliedPaymentEventCondition } from "./shared";
import { writeOrderRows } from "../../order-kernel";

export interface SettlePaymentIssueInput {
    orderId: string;
    /** The provider event: `paymentWebhookIssues[].id` of the order's payments. */
    issueId: string;
    reason: string;
    actorId: string | null;
}

/** Settles one update; `replayed` when it was settled before (a double click or retry), whose first reason stands. */
export async function settlePaymentIssue(db: Database, input: SettlePaymentIssueInput): Promise<{ replayed: boolean }> {
    const reason = input.reason.trim();
    if (!reason) throw new ValidationError("Say how this payment update was settled.");
    const issue = and(eq(webhookEvents.id, input.issueId), eq(webhookEvents.orderId, input.orderId));
    const event = await db.select({ provider: webhookEvents.provider }).from(webhookEvents).where(issue).get();
    if (!event) throw new NotFoundError("Payment update not found");
    const id = await orderEventIdForRequest(input.orderId, "payment_issue_settled", input.issueId);
    const open = and(issue, unappliedPaymentEventCondition())!;
    // One transaction: the line is written only while the update is still open, and the update ends with it.
    const results = await writeOrderRows(db, input.orderId, [
        buildOrderEventInsert(db, {
            id, orderId: input.orderId, kind: "payment_issue_settled", body: reason, data: { provider: event.provider }, actorId: input.actorId,
        }, sql`EXISTS (SELECT 1 FROM ${webhookEvents} WHERE ${open})`),
        webhookEventMove(db, "settle", open).returning({ id: webhookEvents.id }),
    ]);
    if ((results[1] as Array<{ id: string }>).length > 0) return { replayed: false };
    if (await db.select({ id: orderEvents.id }).from(orderEvents).where(eq(orderEvents.id, id)).get()) return { replayed: true };
    // Applied on its own meanwhile, waiting for something else to finish, or no payment update at all.
    throw new ValidationError("This payment update does not wait for anyone.");
}
