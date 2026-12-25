import { storeLimits } from "@scalius/shared/capacity";
import { getTrustedClientIpFromRequest } from "./client-ip";
import { requireWithinRateLimit } from "./rate-limit";

/** What a browser's cart asks for: to be kept (`save`), to be checked or priced (`prepare`), or to become an order (`place`). */
export type CheckoutStep = "save" | "prepare" | "place";

const TOO_MANY = "Too many order requests. Please try again in a minute.";

/**
 * Bounds the work of a checkout step before any of it runs, for invalid carts
 * too. Each cart has its own 60 a minute per step. Its address has a far
 * higher limit, since an office or a mobile network is one address, and
 * placing an order counts apart: nobody's order waits because others behind
 * the same address looked at prices. The cart is charged first, so one that
 * is past its own budget spends nothing of its neighbours'.
 *
 * `cartId` is the storefront context's id. It counts together with the
 * address, so knowing another buyer's id cannot use up their budget.
 */
export async function enforceCheckoutStepLimit(env: Env, request: Request, cartId: string, step: CheckoutStep): Promise<void> {
  const address = getTrustedClientIpFromRequest(request, env);
  await requireWithinRateLimit(env, "RL_STANDARD", `checkout-cart:${step}`, `${cartId}\0${address}`, TOO_MANY);
  await requireWithinRateLimit(env, "RL_STANDARD", step === "place" ? "checkout-place" : "checkout-prepare", address, TOO_MANY, storeLimits().requests.checkoutStepsPerMinute);
}
