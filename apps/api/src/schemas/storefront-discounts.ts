import { z } from "@hono/zod-openapi";
import {
  MAX_SUBMITTED_DISCOUNT_CODES,
  type OrderDiscountLine,
  type StorefrontDiscountOffer,
  type StorefrontDiscountQuote,
} from "@scalius/core/modules/promotions";
import { fromMinor } from "@scalius/shared/money";
import type { AppliedAppDiscount } from "@scalius/core/modules/checkout";

/** Codes the buyer applied, in the order they typed them (no default: absent stays absent). */
export const discountCodeListSchema = z
  .array(z.string().trim().min(1).max(50))
  .max(MAX_SUBMITTED_DISCOUNT_CODES);

/** Codes the buyer applied, in the order they typed them; absent is none. */
export const discountCodesSchema = discountCodeListSchema
  .default([])
  .openapi({ description: "Discount codes the buyer applied. Codes of different discount classes combine when either allows it." });

const appliedDiscountLineSchema = z.object({
  promotionId: z.string().nullable().openapi({ description: "Null for a discount an installed app gave (then `appId` is set)." }),
  appId: z.string().nullable().openapi({ description: "The app that gave the discount; null for the store's own. App discounts apply after the store's." }),
  title: z.string(),
  code: z.string().nullable(),
  amount: z.number().openapi({ description: "Off the items: shown as a discount line." }),
  shippingAmount: z.number().openapi({ description: "Off delivery: shown on the delivery line (\"Free\" with the fee struck through), never as a discount line." }),
});

/** An applied discount in a cart quote. */
export const quotedDiscountLineSchema = appliedDiscountLineSchema.extend({
  replaces: z.string().optional().openapi({
    description: "A code only: the automatic discount it replaced, because the code saves more and the two can't be combined.",
  }),
  perCustomerLimit: z.number().int().optional().openapi({
    description: "A guest's code only: how often one customer may use it. The quote does not say whether this customer did; placing the order refuses a used code (400, `details.reason` `discount_already_used`).",
  }),
});

/** A charge an app added to the order (`OrderCharge`): a row of its own under its title on every page and document. */
export const orderChargeSchema = z.object({
  appId: z.string().openapi({ description: "The app that added it." }),
  key: z.string().openapi({ description: "The app's own name for it, which a refund names it by." }),
  title: z.string().openapi({ description: "What the buyer read." }),
  amountMinor: z.number().int().positive().openapi({ description: "In minor units of the order's currency, as charged: with its tax where prices include tax." }),
  taxMinor: z.number().int().nonnegative(),
  totalMinor: z.number().int().positive().openapi({ description: "What the buyer pays for it: `amountMinor`, and `taxMinor` where prices exclude tax." }),
  taxable: z.boolean(),
  refunded: z.boolean().openapi({ description: "All of it was given back." }),
  refundedMinor: z.number().int().nonnegative().openapi({ description: "What of `totalMinor` was given back, or is on its way. Between 0 and all of it when a part of its refund failed: a refund that names it again gives back the rest." }),
}).openapi("OrderCharge");

/** A discount an order used, as receipts and order pages show it. */
export const orderDiscountLineSchema = appliedDiscountLineSchema.extend({
  kind: z.enum(["buy_x_get_y", "product", "order", "shipping"]).openapi({
    description: "The discount's main effect. Delivery savings are always in `shippingAmount`, whatever the kind.",
  }),
});

/** An order's discount lines in the decimal HTTP contract (receipt and account order page). */
export function presentOrderDiscountLines(lines: OrderDiscountLine[], decimalPlaces: number) {
  return lines.map((line) => ({
    promotionId: line.promotionId,
    appId: line.appId,
    title: line.title,
    code: line.code,
    kind: line.kind,
    amount: fromMinor(line.amountMinor, decimalPlaces),
    shippingAmount: fromMinor(line.shippingAmountMinor, decimalPlaces),
  }));
}

export const discountOfferSchema = z.object({
  promotionId: z.string(),
  title: z.string(),
  code: z.string().nullable(),
  kind: z.enum(["get", "buy"]),
  percentOff: z.number().openapi({ description: "100 means the items are free." }),
  quantity: z.number().int(),
  shortfallAmount: z.number().nullable(),
  products: z.array(z.object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    variantId: z.string().nullable().openapi({ description: "Set for simple products, which can be added in one tap." }),
    price: z.number().nullable(),
  })),
});

export const rejectedDiscountCodeSchema = z.object({
  code: z.string(),
  reason: z.enum([
    "not_found",
    "already_used",
    "minimum_subtotal",
    "minimum_quantity",
    "get_items",
    "buy_items",
    "not_combinable",
    "lower_savings",
    "needs_delivery",
    "delivery_discount_applied",
    "unavailable",
  ]),
  message: z.string(),
  shortfallAmount: z.number().optional(),
  shortfallQuantity: z.number().int().optional(),
  conflictsWith: z.string().optional(),
  offer: discountOfferSchema.optional(),
  bundleSavesMore: z.literal(true).optional().openapi({
    description: "The code applies, but the quantity-bundle saving is bigger, so the bundle prices the order (reason `lower_savings`).",
  }),
});

function presentOffer(offer: StorefrontDiscountOffer, decimalPlaces: number) {
  const { basisPoints, shortfallMinor, ...rest } = offer;
  return {
    ...rest,
    percentOff: basisPoints / 100,
    shortfallAmount: shortfallMinor === null ? null : fromMinor(shortfallMinor, decimalPlaces),
  };
}

/**
 * The buyer-facing discount facts of a quote, in the decimal HTTP contract:
 * the store's discounts, then the apps' (in the order they applied).
 */
export function presentStorefrontDiscountQuote(
  quote: StorefrontDiscountQuote,
  decimalPlaces: number,
  appDiscounts: readonly AppliedAppDiscount[] = [],
) {
  return {
    discounts: [
      ...quote.discounts.map(({ amountMinor, shippingAmountMinor, ...line }) => ({
        ...line,
        appId: null,
        amount: fromMinor(amountMinor, decimalPlaces),
        shippingAmount: fromMinor(shippingAmountMinor, decimalPlaces),
      })),
      ...appDiscounts.map((discount) => ({
        promotionId: null,
        appId: discount.pluginId,
        title: discount.title,
        code: discount.code,
        amount: fromMinor(discount.amountMinor, decimalPlaces),
        shippingAmount: fromMinor(discount.shippingAmountMinor, decimalPlaces),
      })),
    ],
    offers: quote.offers.map((offer) => presentOffer(offer, decimalPlaces)),
    rejectedCodes: quote.rejectedCodes.map(({ shortfallMinor, offer, ...rejection }) => ({
      ...rejection,
      ...(shortfallMinor === undefined ? {} : { shortfallAmount: fromMinor(shortfallMinor, decimalPlaces) }),
      ...(offer ? { offer: presentOffer(offer, decimalPlaces) } : {}),
    })),
  };
}
