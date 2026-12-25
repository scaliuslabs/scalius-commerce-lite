// The buyer of an unpaid online checkout pays another way or changes the
// cart: the order ends (its items, gift cards and code are free again) and the
// cart opens. Only this browser's own receipt does it, never a payment link:
// its holder may be paying for someone else. An order that cannot end (paid
// meanwhile, a payment under way) goes to its payment page, which says why.
import type { APIRoute } from "astro";
import { shouldRejectCrossOriginCookieRequest } from "@scalius/shared/request-origin-guard";
import { FORM_REQUEST_MAX_BYTES, readBoundedForm } from "@/lib/bounded-body";
import { PRIVATE_NO_STORE_CACHE_CONTROL } from "@/lib/cache-policy";
import { readOrderReceiptCookie } from "@/lib/order-receipt-cookie";
import { PAY_ORDER_ID, startCheckoutOver } from "@/lib/pay-page";
import { serverPagePath } from "@/lib/server-presence";

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  if (shouldRejectCrossOriginCookieRequest(request)) return new Response(null, { status: 403 });
  const posted = await readBoundedForm(request, FORM_REQUEST_MAX_BYTES);
  const asked = posted.ok ? posted.value.get("orderId") : null;
  const orderId = typeof asked === "string" && PAY_ORDER_ID.test(asked) ? asked : null;
  const receipt = orderId ? readOrderReceiptCookie(request.headers.get("cookie"), orderId) : null;
  const ended = orderId && receipt ? await startCheckoutOver(request, { orderId, receiptToken: receipt }) : false;
  return new Response(null, {
    status: 303,
    headers: {
      Location: serverPagePath(ended || !orderId ? "/cart" : `/pay?orderId=${encodeURIComponent(orderId)}`),
      "Cache-Control": PRIVATE_NO_STORE_CACHE_CONTROL,
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow, noarchive",
    },
  });
};
