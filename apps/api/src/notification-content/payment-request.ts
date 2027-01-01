// Send-time content for `payment_request`: what the payment page asks for now
// and its private link. The token is made here, when the message goes out
// (the same at every try of it), so it is never in the outbox; its values are scrubbed from every
// receipt (`CODE_BEARING_NOTIFICATION_TYPES`). An order that asks for nothing
// any more, one no online method can take now, and one whose links staff
// turned off after the message was queued, sends nothing, and its timeline
// says why. See `./digital.ts` for
// the resolver contract.
import type { Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { eq } from "drizzle-orm";
import { amountToPayText, buyerMessageScope, buyerStorefrontLink, readStoreIdentity, type NotificationExtraTemplateData } from "@scalius/core/modules/notifications";
import { issuePayLink, orderLineTypesSql, parseOrderLineTypes, recordOrderEvent } from "@scalius/core/modules/orders";
import { getUnpayableOrderReason, paymentHeldSql } from "@scalius/core/modules/payments";
import { orderAsksFor } from "../routes/payment/payment-session-policy";
import { orderDueMinor } from "@scalius/shared/order-due";
import { getCredentialEncryptionKey } from "../utils/encryption-key";

export async function resolvePaymentRequestContent(
  db: Database,
  env: Env,
  message: { outboxId: string; orderId: string; data: Record<string, unknown> },
  ctx: ExecutionContext,
): Promise<NotificationExtraTemplateData | null> {
  const { orderId, data } = message;
  const order = await db.select({
    id: orders.id,
    status: orders.status,
    paymentStatus: orders.paymentStatus,
    totalAmountMinor: orders.totalAmountMinor,
    paidAmountMinor: orders.paidAmountMinor,
    balanceDueMinor: orders.balanceDueMinor,
    currencyCode: orders.currencyCode,
    currencyDecimalPlaces: orders.currencyDecimalPlaces,
    shippingMethodKind: orders.shippingMethodKind,
    requiresShipping: orders.requiresShipping,
    deletedAt: orders.deletedAt,
    presence: orders.presence,
    held: paymentHeldSql(orderId),
    lineTypes: orderLineTypesSql(),
  }).from(orders).where(eq(orders.id, orderId)).get();
  if (!order) return null;
  const notSent = async (reason: "held" | "nothing_due" | "not_payable" | "turned_off") => {
    await recordOrderEvent(db, { orderId, kind: "payment_link", actorId: null, data: { change: "not_sent", reason, via: data.channel ?? null }, requestKey: `not-sent:${message.outboxId}` });
    return null;
  };
  if (orderDueMinor(order) <= 0 || getUnpayableOrderReason(order)) return notSent("nothing_due");
  if (order.held) return notSent("held");
  // It could be paid when staff pressed Send; a message that waited may find its last method off.
  const { orderTakesOnlinePayment } = await import("../routes/payment/payment-session-create");
  if (!await orderTakesOnlinePayment({ db, env, ctx }, orderId)) return notSent("not_payable");
  // Without a Store URL there is no link to send: retry until the merchant fills it in (then dead-letter).
  if (!buyerStorefrontLink(env.STOREFRONT_URL, order.presence, "/")) throw new Error("Store URL is not configured; payment links need it.");
  const scope = buyerMessageScope(await readStoreIdentity(db), order.presence);
  const owed = await orderAsksFor(db, { ...order, fulfillmentTypes: parseOrderLineTypes(order.lineTypes) });
  const secret = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
  const link = await issuePayLink(db, { orderId, for: "message", ...(secret ? { message: { id: message.outboxId, secret } } : {}), turnedOff: typeof data.turnedOff === "number" ? data.turnedOff : 0 });
  if (!link) return notSent("turned_off");
  return {
    amount_due: amountToPayText(order, owed, scope),
    payment_link: buyerStorefrontLink(env.STOREFRONT_URL, order.presence, link.path)!,
  };
}
