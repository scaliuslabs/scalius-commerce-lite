// /pay/<token>: the private link staff sent, or an order email's. The token
// goes into this order's HttpOnly cookie and the buyer to `/pay?orderId=…`,
// so no page that runs a script, and no referrer, ever holds it.
import type { APIRoute } from "astro";
import { PRIVATE_NO_STORE_CACHE_CONTROL } from "@/lib/cache-policy";
import { createPayLinkCookieHeader } from "@/lib/order-receipt-cookie";
import { openPayLink } from "@/lib/pay-page";
import { serverPagePath } from "@/lib/server-presence";

export const prerender = false;

export const GET: APIRoute = async ({ params, request }) => {
  const token = params.token ?? "";
  const opened = await openPayLink(request, token);
  const headers = new Headers({
    "Cache-Control": PRIVATE_NO_STORE_CACHE_CONTROL,
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  });
  if (opened.link === "active") {
    headers.append("Set-Cookie", createPayLinkCookieHeader(opened.orderId, token));
    headers.set("Location", serverPagePath(`/pay?orderId=${encodeURIComponent(opened.orderId)}`));
  } else {
    headers.set("Location", serverPagePath(`/pay?link=${opened.link}`));
  }
  return new Response(null, { status: 303, headers });
};
