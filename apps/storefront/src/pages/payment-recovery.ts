// /payment-recovery?orderId=…: the link staff sent buyers up to 2.0.0-rc.2,
// before payment links. Track your order takes the order from here: a code to
// its own contact opens it, and it can be paid. Nothing is looked up, so an
// unknown order gets the same answer.
import type { APIRoute } from "astro";
import { PRIVATE_NO_STORE_CACHE_CONTROL } from "@/lib/cache-policy";
import { serverPagePath } from "@/lib/server-presence";

export const prerender = false;

export const GET: APIRoute = ({ url }) => {
  const orderId = url.searchParams.get("orderId")?.trim() ?? "";
  const order = /^[A-Za-z0-9_-]{1,128}$/.test(orderId) ? `?order=${orderId}` : "";
  return new Response(null, {
    status: 302,
    headers: {
      Location: serverPagePath(`/track-order${order}`),
      "Cache-Control": PRIVATE_NO_STORE_CACHE_CONTROL,
      "X-Robots-Tag": "noindex, nofollow, noarchive",
    },
  });
};
