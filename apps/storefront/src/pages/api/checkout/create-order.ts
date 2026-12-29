// src/pages/api/checkout/create-order.ts
// Server-side proxy: keeps checkout same-origin while calling the public,
// proof/origin-guarded backend order route.

import { isSettledAtCheckout } from "@scalius/shared/order-payment-methods";
import type { APIRoute } from "astro";
import { shouldRejectCrossOriginCookieRequest } from "@scalius/shared/request-origin-guard";
import type { CreateOrderPayload } from "@/lib/api/types";
import { createOrder } from "../../../lib/api/orders";
import { checkoutTrackingSignals } from "../../../lib/tracking/checkout-signals";
import { getCheckoutErrorMessage } from "../../../lib/checkout/error-messages";
import {
  ENDED_CUSTOMER_SESSION_COOKIES,
  getCustomerSessionTokenFromCookie,
} from "../../../lib/customer-session-cookie";
import {
  createOrderReceiptCookieHeader,
  createOrderReceiptFinalizeCookieHeader,
} from "../../../lib/order-receipt-cookie";
import { CART_REQUEST_MAX_BYTES, payloadTooLargeResponse, readBoundedJson } from "@/lib/bounded-body";
import { withRateLimitWait } from "@/lib/rate-limited";

type CheckoutCreateOrderPayload = CreateOrderPayload & {
  /** The context revision of the quote the buyer reviewed. */
  expectedRevision?: unknown;
};

export const POST: APIRoute = async ({ request }) => {
  if (shouldRejectCrossOriginCookieRequest(request)) {
    return new Response(JSON.stringify({ success: false, error: "Cross-origin cookie request denied" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const body = await readBoundedJson(request, CART_REQUEST_MAX_BYTES);
    if (!body.ok && body.reason === "too_large") return payloadTooLargeResponse();
    if (!body.ok || typeof body.value !== "object" || body.value === null) throw new SyntaxError("Order request is not JSON");
    const rawPayload = body.value as CheckoutCreateOrderPayload;
    const { expectedRevision, ...payload } = rawPayload;
    const customerSessionToken = getCustomerSessionTokenFromCookie(request.headers.get("cookie"));

    // The buyer's consent and first-party tracking ids, read here from the
    // buyer's own request (the browser never sends them in the body). The
    // order is placed from the buyer's storefront context, at the revision
    // of the quote they reviewed.
    const result = await createOrder(
      { ...payload, trackingSignals: checkoutTrackingSignals(request) },
      {
        customerSessionToken,
        cookieHeader: request.headers.get("cookie"),
        buyerHeaders: request.headers,
        ...(typeof expectedRevision === "number" && Number.isSafeInteger(expectedRevision) && expectedRevision >= 1
          ? { expectedRevision }
          : {}),
      },
    );
    const contextCookie: Record<string, string> = result.setCookie ? { "Set-Cookie": result.setCookie } : {};

    if (!result.success) {
      // The API's rate limit keeps its wait, in the details and in Retry-After (`rate-limited.ts`).
      const wait = withRateLimitWait(result.details, result.retryAfterSeconds);
      return new Response(JSON.stringify({
        success: false,
        error: getCheckoutErrorMessage(result.error),
        errorCode: result.errorCode,
        details: wait.details,
      }), {
        status: result.status && result.status >= 400 ? result.status : 400,
        headers: { "Content-Type": "application/json", ...wait.headers, ...contextCookie },
      });
    }

    const responseData: Record<string, unknown> = {
      id: result.orderId,
      totalAmount: result.totalAmount,
      paymentMethod: result.paymentMethod,
    };

    if (!result.orderId || !result.receiptToken) {
      return new Response(JSON.stringify({
        success: false,
        error: "Order receipt proof missing. Please contact support before retrying payment.",
      }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
    }

    const headers = new Headers({ "Content-Type": "application/json" });
    if (result.setCookie) headers.append("Set-Cookie", result.setCookie);
    // The order was placed as a guest's: the ended session's cookies go.
    if (result.customerSessionEnded) {
      for (const cookie of ENDED_CUSTOMER_SESSION_COOKIES) headers.append("Set-Cookie", cookie);
    }
    const receiptCookie = createOrderReceiptCookieHeader(result.orderId, result.receiptToken);
    if (receiptCookie) {
      headers.append("Set-Cookie", receiptCookie);
    }
    const finalizeCookie = createOrderReceiptFinalizeCookieHeader(result.orderId);
    if (finalizeCookie) {
      headers.append("Set-Cookie", finalizeCookie);
    }

    return new Response(JSON.stringify({
      success: true,
      data: responseData,
    }), {
      status: 200,
      headers,
    });
  } catch (err: unknown) {
    console.error("[checkout/create-order] Error:", err);
    return new Response(JSON.stringify({ success: false, error: "Internal server error" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
};
