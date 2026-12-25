import { NO_PAYMENT_METHOD } from "@scalius/shared/order-payment-methods";
import type { GatewayHandler, PaymentContext, PaymentResult } from "../types";
import { createOrder } from "../create-order";
import { pagePath } from "@/lib/presence-url";
import { paymentFailure } from "./failure";

/** The payment method of an order the buyer's gift cards pay in full. */
export const GIFT_CARD_PAYMENT_METHOD = "gift_card";

/**
 * Nothing is left to collect (the quote's only method is `gift_card`: the
 * cards cover the whole order; or `none`: it costs nothing): place the order.
 */
const settledHandler = (id: string): GatewayHandler => ({
  id,

  async processPayment(ctx: PaymentContext): Promise<PaymentResult> {
    try {
      const { orderId } = await createOrder(ctx.checkoutData, id);
      ctx.onOrderCreated?.(orderId, id);
      return {
        success: true,
        redirectUrl: pagePath(`/order-success?orderId=${encodeURIComponent(orderId)}`),
      };
    } catch (err: unknown) {
      return paymentFailure(err, ctx, "orderProcessingFailedText");
    }
  },
});

export const giftCardHandler = settledHandler(GIFT_CARD_PAYMENT_METHOD);
export const nothingToPayHandler = settledHandler(NO_PAYMENT_METHOD);
