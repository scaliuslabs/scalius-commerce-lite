// The buyer's view of an order (`@scalius/shared/buyer-order-view`) as the
// receipt, the account order, the account orders list and the order lookup
// send it: one server decision the storefront only words.
import { z } from "@hono/zod-openapi";
import {
  BUYER_ORDER_KINDS,
  BUYER_ORDER_STATUS_WORDS,
  BUYER_PAYMENT_ACTIONS,
  buyerOrderDetailView,
  type BuyerOrderDetailView,
} from "@scalius/shared/buyer-order-view";
import { CASH_DUE_PLACES } from "@scalius/shared/order-payment-methods";
import { ORDER_PAYMENT_WORDS } from "@scalius/shared/order-payment-words";
import { buyerOrderFacts, type BuyerOrderFactsRow } from "@scalius/core/modules/orders";
import { keepsPaymentMethodSchema } from "../../schemas/order-lines";
import { PAYMENT_RECOVERY_REFUSALS, type CustomerPaymentSessionRecovery } from "../payment/payment-session-create";
import { DEPOSIT_RESTS } from "../payment/payment-session-policy";

export const cashDueSchema = z.enum(CASH_DUE_PLACES).nullable().openapi({
  description: "How what the order still owes (`balanceDue`) is paid when it is paid in cash: where the order is handed over (`on_delivery`, `at_pickup`, `at_service`). A cash order, or the rest of the store's advance once that is paid: paying it online is a choice. Null when nothing is owed, and when it is asked for now, later or by invoice.",
});

export const buyerOrderViewSchema = z.object({
  kind: z.enum(BUYER_ORDER_KINDS),
  status: z.enum(BUYER_ORDER_STATUS_WORDS).openapi({ description: "The order's one status word key, by where it is and how it reaches the buyer." }),
  cashDue: cashDueSchema,
  payment: z.enum(ORDER_PAYMENT_WORDS).nullable().openapi({ description: "The shared payment word key (`orderPaymentWord`); null for a payment status the platform does not write. A lookup never sees a dispute." }),
}).openapi("BuyerOrderView");

export const buyerOrderDetailViewSchema = buyerOrderViewSchema.extend({
  refundOnItsWay: z.boolean().openapi({ description: "A refund to the buyer is in flight, one its provider accepted and is completing included." }),
  paymentAction: z.enum(BUYER_PAYMENT_ACTIONS).nullable().openapi({
    description: "The payment the buyer may make now: `retry` a pending or failed payment, `pay_balance` the rest of a placed order early; null when the session route would start none.",
  }),
}).openapi("BuyerOrderDetailView");

export const buyerPaymentRecoverySchema = z.object({
  eligible: z.boolean(),
  gateway: z.string().nullable().openapi({ description: "The method a payment starts first." }),
  gateways: z.array(z.string()).openapi({ description: "Every method a session would be accepted for, the order's own first." }),
  paymentType: z.enum(["full", "deposit", "balance"]).nullable(),
  amountDue: z.number(),
  restDue: z.enum(DEPOSIT_RESTS).nullable().openapi({ description: "After a deposit (`paymentType`): how the rest is paid, in cash where the order is handed over (`on_delivery`, `at_pickup`, `at_service`) or `later`, never in cash at the door. Null when this payment leaves nothing to pay." }),
  refusal: z.enum(PAYMENT_RECOVERY_REFUSALS).nullable().openapi({ description: "Why no session would start, a code the storefront words; null exactly when eligible." }),
  requiresCardForm: z.boolean(),
  hostedRedirect: z.boolean(),
  keepsPaymentMethod: keepsPaymentMethodSchema,
}).openapi("BuyerPaymentRecovery");

/** The receipt's and the account order's view, from the order row, its payment recovery and its refunds. */
export function presentBuyerOrderDetailView(
  order: BuyerOrderFactsRow,
  proof: "receipt" | "account",
  paymentRecovery: Pick<CustomerPaymentSessionRecovery, "eligible"> | null,
  refundInFlight: boolean,
): BuyerOrderDetailView {
  return buyerOrderDetailView(buyerOrderFacts(order), proof, { refundInFlight, paymentRecoverable: paymentRecovery?.eligible === true });
}
