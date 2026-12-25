// Send-time content for `payment_request`: what the order owes now and a
// fresh private link to pay it. The token is made here, when the message
// goes out, so it is never in the outbox; its values are scrubbed from every
// receipt (`CODE_BEARING_NOTIFICATION_TYPES`). An order that owes nothing any
// more sends nothing. See `./digital.ts` for the resolver contract.
import type { Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { eq } from "drizzle-orm";
import { buyerMessageScope, buyerStorefrontLink, readStoreIdentity, type NotificationExtraTemplateData } from "@scalius/core/modules/notifications";
import { issuePayLink } from "@scalius/core/modules/orders";
import { getUnpayableOrderReason } from "@scalius/core/modules/payments";
import { formatMoney } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";

export async function resolvePaymentRequestContent(
  db: Database,
  env: Env,
  orderId: string,
): Promise<NotificationExtraTemplateData | null> {
  const order = await db.select({
    status: orders.status,
    paymentStatus: orders.paymentStatus,
    balanceDueMinor: orders.balanceDueMinor,
    currencyCode: orders.currencyCode,
    currencyDecimalPlaces: orders.currencyDecimalPlaces,
    deletedAt: orders.deletedAt,
    presence: orders.presence,
  }).from(orders).where(eq(orders.id, orderId)).get();
  if (!order || order.balanceDueMinor <= 0 || getUnpayableOrderReason(order)) return null;
  // Without a Store URL there is no link to send: retry until the merchant fills it in (then dead-letter).
  if (!buyerStorefrontLink(env.STOREFRONT_URL, order.presence, "/")) throw new Error("Store URL is not configured; payment links need it.");
  const { language } = buyerMessageScope(await readStoreIdentity(db), order.presence);
  const { path } = await issuePayLink(db, { orderId });
  return {
    amount_due: formatMoney(fromMinor(order.balanceDueMinor, order.currencyDecimalPlaces), { code: order.currencyCode, language }),
    payment_link: buyerStorefrontLink(env.STOREFRONT_URL, order.presence, path)!,
  };
}
