// /pay/<token>: the private link staff sent, or an order email's. The token
// goes into this order's HttpOnly cookie and the buyer to `/pay?orderId=…`,
// so no page that runs a script, and no referrer, ever holds it.
import type { APIRoute } from "astro";
import { PRIVATE_NO_STORE_CACHE_CONTROL } from "@/lib/cache-policy";
import { createPayLinkCookieHeader } from "@/lib/order-receipt-cookie";
import { PAY_LINK_TOKEN, readPayView } from "@/lib/pay-page";
import { serverPagePath } from "@/lib/server-presence";

export const prerender = false;

export const GET: APIRoute = async ({ params, request }) => {
  const token = params.token ?? "";
  const view = PAY_LINK_TOKEN.test(token) ? await readPayView(request, token) : { link: "unknown" as const };
  const headers = new Headers({
    "Cache-Control": PRIVATE_NO_STORE_CACHE_CONTROL,
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  });
  if (view.link === "active") {
    headers.append("Set-Cookie", createPayLinkCookieHeader(view.order.id, token));
    headers.set("Location", serverPagePath(`/pay?orderId=${encodeURIComponent(view.order.id)}`));
  } else {
    headers.set("Location", serverPagePath(`/pay?link=${view.link}`));
  }
  return new Response(null, { status: 303, headers });
};
