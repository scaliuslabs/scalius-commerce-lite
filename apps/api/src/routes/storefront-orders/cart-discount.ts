// The cart's discounts on the cart check (the context's `checkout/validate`, with
// the codes held in its state): the cart page and the drawer read the applied codes'
// effect from the check they already make, priced by the check's own
// validated cart, delivery, destination, attributes and buyer, through the
// same authorities the quote calls (the store's discounts, then the apps').
import { z } from "@hono/zod-openapi";
import {
  appCartDestinationOf,
  checkStorefrontCartRules,
  platformDiscountClasses,
  previewStorefrontAppDiscounts,
  quotePlatformDiscount,
  readAppCart,
  wantsAppCart,
  type AppCartSource,
  type AppDiscountResolution,
  type CheckoutAppFunctions,
  type CheckoutRuleError,
  type StorefrontCartValidationResult,
  type StorefrontDeliveryPreflightResult,
} from "@scalius/core/modules/checkout";
import type { Database } from "@scalius/database/client";
import type { DiscountCodeClaim } from "@scalius/shared/checkout-app-facts";
import { fromMinor } from "@scalius/shared/money";
import { PLUGIN_EXTENSION_RUN, type FunctionCart } from "@scalius/shared/plugins";
import type { PricingCurrency } from "@scalius/shared/currency-policy";
import { presentmentPricingCurrency, type PresentmentMoney } from "@scalius/shared/presentment";
import {
  discountOfferSchema,
  presentStorefrontDiscountQuote,
  quotedDiscountLineSchema,
  rejectedDiscountCodeSchema,
} from "../../schemas/storefront-discounts";

export const cartDiscountSchema = z.object({
  totalDiscount: z.number(),
  bundleDiscountAmount: z.number().openapi({ description: "Quantity-bundle saving included in totalDiscount (0 when the promotions save more)." }),
  bundles: z.array(z.object({
    productId: z.string(),
    quantity: z.number().int(),
    discountType: z.enum(["percentage", "fixed_price"]),
    label: z.string().nullable(),
  })),
  discounts: z.array(quotedDiscountLineSchema),
  offers: z.array(discountOfferSchema),
  rejectedCodes: z.array(rejectedDiscountCodeSchema),
  lineDiscounts: z.array(z.object({
    index: z.number().int().min(0).openapi({ description: "The line's position in the request's `items`." }),
    discountMinor: z.number().int().min(0),
  })).openapi({
    description: "Each buyer line's share of the store's own discounts (promotions or quantity bundles), as checkout allocates it: a line it pays in full (a free gift) reads free. Store apps' discounts are not split by line here.",
  }),
}).openapi({
  description: "The applied codes with the store's automatic discounts, then the installed apps' (as checkout stacks them), on the lines this check can sell. Codes that do not apply are listed with the reason and add nothing. The checkout quote stays authoritative.",
}).openapi("StorefrontCartDiscount");

export type CartDiscount = z.infer<typeof cartDiscountSchema>;

/**
 * The apps' part of the cart check, and the applied codes' effect when it was
 * asked: the store's discounts, then one cart the apps read (the quote's:
 * those discounts, the codes, the buyer) for their rules, their discounts and
 * their blocks. Before a delivery is priced only the discounts are told the
 * country; to a rule and a block the destination is not known yet, since a
 * released rule may refuse an address with no city (tests/replay holds it).
 */
export async function priceCartCheck(
  db: Database,
  input: {
    cart: Pick<StorefrontCartValidationResult, "items" | "bundles" | "marketContext" | "pricingSegmentIds">;
    money: PresentmentMoney;
    apps: CheckoutAppFunctions | undefined;
    /** The check found nothing to repair: the apps' rules are asked, and their blocks see the cart. */
    valid: boolean;
    /** The codes the buyer entered; absent: no discount is priced or answered. */
    codes: readonly string[] | undefined;
    /** Read only when a discount or an app needs it. */
    customerId: string | null | PromiseLike<string | null>;
    /** The delivery the check priced; null before one is chosen. */
    delivery: Pick<StorefrontDeliveryPreflightResult, "shippingMinor" | "shippingShares" | "fulfilment" | "address" | "cityName" | "zoneName"> | null;
    /** Nothing in the cart ships: delivery is known to cost nothing. */
    shipsNothing: boolean;
    /** Where the cart ships before a delivery is priced (its country), as the check's line prices read it. */
    destination: AppCartSource["destination"];
    attributes: Record<string, string> | undefined;
    channel: FunctionCart["channel"];
    /** The buyer's lines (the request's `items`): each one's share is answered by its position. */
    buyerLineCount: number;
  },
): Promise<{ ruleErrors: CheckoutRuleError[]; discount?: CartDiscount; appCart: FunctionCart | null }> {
  const { cart, money, delivery, apps, valid, codes } = input;
  const currency = presentmentPricingCurrency(money);
  const shippingMinor = delivery?.shippingMinor ?? 0;
  // The same authority as the tax quote and the order (pricing.ts quotePlatformDiscount).
  let platform: Awaited<ReturnType<typeof quotePlatformDiscount>> | null = null;
  const pricePlatform = async (claims: readonly DiscountCodeClaim[]) => quotePlatformDiscount(db, {
    claims,
    items: cart.items,
    currency: { code: currency.code, priceIncrementMinor: currency.priceIncrementMinor },
    money,
    codes: codes ?? [],
    customerId: await input.customerId,
    segmentCustomerId: await input.customerId,
    shippingMinor,
    ...(delivery?.shippingShares ? { shippingShares: delivery.shippingShares } : {}),
    // Before a delivery option, delivery discounts wait (`needs_delivery`) instead of failing.
    shippingKnown: delivery !== null || input.shipsNothing,
  });
  const points = [
    ...(valid ? ["cart.validate", PLUGIN_EXTENSION_RUN] as const : []),
    ...(codes ? ["checkout.discounts"] as const : []),
  ];
  // The cart's facts are read while the discounts are priced; the apps are asked once both are known.
  const pricing = codes ? pricePlatform([]) : Promise.resolve(null);
  const readCart = async () => (cart.items.length > 0 && wantsAppCart(apps, points) ? readAppCart(db, apps, points, {
    cart: { ...cart, money },
    channel: input.channel,
    customerId: await input.customerId,
    destination: delivery ? appCartDestinationOf(delivery) : input.destination,
    discountCodes: codes ?? [],
    attributes: input.attributes,
    platform: pricing.then((priced) => priced?.allocation),
  }) : null);
  const [first, appCart] = await Promise.all([pricing, readCart()]);
  const checkCart = !valid || !appCart ? null : delivery ? appCart : { ...appCart, cart: { ...appCart.cart, destination: null } };
  platform = first;
  const [ruleErrors, appDiscounts] = await Promise.all([
    checkStorefrontCartRules(apps, checkCart),
    first ? previewStorefrontAppDiscounts(apps, appCart, {
      allocation: first.allocation,
      classes: platformDiscountClasses(first),
      shippingMinor,
      withClaims: async (claims) => (platform = await pricePlatform(claims)),
    }) : null,
  ]);
  return {
    ruleErrors,
    ...(platform ? { discount: presentCartDiscount(cart, currency, platform, appDiscounts, input.buyerLineCount) } : {}),
    appCart: checkCart?.cart ?? null,
  };
}

/** The cart's discounts as checkout will price them, for the lines the check validated. */
function presentCartDiscount(
  cart: Pick<StorefrontCartValidationResult, "items" | "bundles">,
  currency: PricingCurrency,
  platform: Awaited<ReturnType<typeof quotePlatformDiscount>>,
  appDiscounts: AppDiscountResolution | null,
  buyerLineCount: number,
): CartDiscount {
  // A code an app claimed is the app's, not an unknown code.
  const claimed = new Set(appDiscounts?.claimedCodes ?? []);
  const quote = claimed.size > 0
    ? {
      ...platform.discount,
      rejectedCodes: platform.discount.rejectedCodes.filter((rejection) =>
        !(rejection.reason === "not_found" && claimed.has(rejection.code.trim().toUpperCase()))),
    }
    : platform.discount;
  const appDiscountMinor = (appDiscounts?.merchandiseMinor ?? 0) + (appDiscounts?.shippingMinor ?? 0);
  // Each buyer line's share: a kit's lines (its items) and an app's rewritten lines speak for the buyer's line.
  const sourceOf = new Map(cart.items.map((item, position) => [platform.lineIds[position]!, item.sourceIndex]));
  const shares = new Array<number>(buyerLineCount).fill(0);
  for (const line of platform.allocation?.lines ?? []) {
    const index = sourceOf.get(line.lineId);
    if (index !== undefined && index >= 0 && index < shares.length) shares[index] = shares[index]! + line.amountMinor;
  }
  return {
    totalDiscount: fromMinor(
      (quote.applied?.totalDiscountMinor ?? 0) + platform.bundleDiscountMinor + appDiscountMinor,
      currency.decimalPlaces,
    ),
    bundleDiscountAmount: fromMinor(platform.bundleDiscountMinor, currency.decimalPlaces),
    bundles: (platform.bundleDiscountMinor > 0 ? cart.bundles ?? [] : []).map((bundle) => ({
      productId: bundle.productId,
      quantity: bundle.quantity,
      discountType: bundle.discountType,
      label: bundle.label,
    })),
    ...presentStorefrontDiscountQuote(quote, currency.decimalPlaces, appDiscounts?.applied ?? []),
    lineDiscounts: shares.map((discountMinor, index) => ({ index, discountMinor })),
  };
}
