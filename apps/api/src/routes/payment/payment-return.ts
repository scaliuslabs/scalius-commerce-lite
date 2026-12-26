// A buyer back from a hosted payment page. Some providers (bKash) take the
// money only when the return is verified, so the page the buyer comes back
// from is looked up first: one that may still be paid is verified; one the
// store has closed, or whose order can take no more money, is only asked
// about, and nothing is taken.
import type { SessionStatus } from "@scalius/shared/payment-session-state";
import { and, eq, inArray, or, sql } from "drizzle-orm";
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

/** A return link carries about ten fields; one with more than this is nobody's. */
const MOST_RETURN_FIELDS = 40;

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
  // The provider's own reference comes first: it names what the app would take the money of. The attempt in
  // the link serves a provider that sends none back; a link that lost it, or carries another page's, must not
  // open a closed page.
  const references = Object.values(request.query).filter((value) => value.length > 0 && value.length <= 256);
  if (references.length > MOST_RETURN_FIELDS) return { event: null, tookNothing: false };
  const attempt = request.query[RETURN_ATTEMPT_PARAM];
  const correlationId = named.orderId && named.paymentType && attempt ? buildPaymentCorrelationId(named.orderId, named.paymentType, attempt) : null;
  const pages = await db.select({
    status: paymentSessionAttempts.status,
    providerRef: paymentSessionAttempts.providerSessionId,
    orderId: paymentSessionAttempts.orderId,
    order: { status: orders.status, paymentStatus: orders.paymentStatus, deletedAt: orders.deletedAt },
  })
    .from(paymentSessionAttempts)
    .innerJoin(orders, eq(orders.id, paymentSessionAttempts.orderId))
    .where(and(eq(paymentSessionAttempts.gateway, gateway.id), or(
      references.length > 0 ? inArray(paymentSessionAttempts.providerSessionId, references) : undefined,
      correlationId ? and(eq(paymentSessionAttempts.orderId, named.orderId), eq(paymentSessionAttempts.providerCorrelationId, correlationId)) : undefined,
    ) ?? sql`1 = 0`))
    .limit(MOST_RETURN_FIELDS)
    .all();
  const page = pages.find(({ providerRef }) => providerRef && references.includes(providerRef)) ?? pages[0];
  if (page?.providerRef && gateway.queryPayment && (!TAKES_MONEY(page.status) || getUnpayableOrderReason(page.order))) {
    const { providerRef } = page;
    // The buyer opened the return of a payment that landed again.
    if (page.status === "paid") return { event: null, tookNothing: false };
    const { event } = await withPaymentProviderDeadline(gateway.label, (signal, requestTimeoutMs) =>
      gateway.queryPayment!({ providerRef, orderId: page.orderId, requestTimeoutMs }, { settings, signal }));
    return event ? { event } : { event: null, tookNothing: true };
  }
  const verification = await withPaymentProviderDeadline(gateway.label, (signal) => gateway.verifyReturn!(request, { settings, signal }));
  return verification.status === "event" ? { event: verification.event } : { event: null, tookNothing: false };
}
