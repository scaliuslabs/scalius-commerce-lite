// A buyer back from a hosted payment page. Some providers (bKash) take the
// money only when the return is verified, so the page the buyer comes back
// from is looked up first: one that may still be paid is verified; one the
// store has closed, or whose order can take no more money, is only asked
// about, and nothing is taken.
import type { SessionStatus } from "@scalius/shared/payment-session-state";
import { and, eq } from "drizzle-orm";
import { orders, paymentSessionAttempts } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import {
  buildPaymentCorrelationId,
  getUnpayableOrderReason,
  type GatewayRequest,
  type GatewaySettings,
  type PaymentEvent,
  type PaymentGateway,
  type PaymentType,
  SESSION_HOLD,
} from "@scalius/core/modules/payments";
import { withPaymentProviderDeadline } from "./payment-provider-deadline";

/** The return URL's name for the attempt it belongs to: the last part of its merchant reference. */
export const RETURN_ATTEMPT_PARAM = "attempt";

const TAKES_MONEY = (status: string) => status !== "cancelling" && SESSION_HOLD[status as SessionStatus]?.payable === true;

export type ReturnAnswer =
  | { event: PaymentEvent; tookNothing?: never }
  /** `tookNothing`: the page was closed and its provider holds no payment for it. */
  | { event: null; tookNothing: boolean };

export async function answerOfReturn(
  db: Database,
  gateway: PaymentGateway,
  settings: GatewaySettings,
  request: GatewayRequest,
  named: { orderId: string; paymentType: PaymentType | "" },
): Promise<ReturnAnswer> {
  const attempt = request.query[RETURN_ATTEMPT_PARAM];
  const page = named.orderId && named.paymentType && attempt
    ? await db.select({
        status: paymentSessionAttempts.status,
        providerRef: paymentSessionAttempts.providerSessionId,
        order: { status: orders.status, paymentStatus: orders.paymentStatus, deletedAt: orders.deletedAt },
      })
        .from(paymentSessionAttempts)
        .innerJoin(orders, eq(orders.id, paymentSessionAttempts.orderId))
        .where(and(
          eq(paymentSessionAttempts.orderId, named.orderId),
          eq(paymentSessionAttempts.gateway, gateway.id),
          eq(paymentSessionAttempts.providerCorrelationId, buildPaymentCorrelationId(named.orderId, named.paymentType, attempt)),
        ))
        .get()
    : undefined;
  if (page?.providerRef && gateway.queryPayment && (!TAKES_MONEY(page.status) || getUnpayableOrderReason(page.order))) {
    const { providerRef } = page;
    // The buyer opened the return of a payment that landed again.
    if (page.status === "paid") return { event: null, tookNothing: false };
    const { event } = await withPaymentProviderDeadline(gateway.label, (signal, requestTimeoutMs) =>
      gateway.queryPayment!({ providerRef, orderId: named.orderId, requestTimeoutMs }, { settings, signal }));
    return event ? { event } : { event: null, tookNothing: true };
  }
  const verification = await withPaymentProviderDeadline(gateway.label, (signal) => gateway.verifyReturn!(request, { settings, signal }));
  return verification.status === "event" ? { event: verification.event } : { event: null, tookNothing: false };
}
