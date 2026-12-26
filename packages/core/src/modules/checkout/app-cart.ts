// The storefront cart the store's apps see. Every checkout hook of a buyer's
// cart (its lines, line prices, rules, discounts, delivery options, payment
// methods and Buyer UI) reads it from `readAppCart`, so no hook is told less
// than another and a new fact is added here once. Its facts and the apps'
// declared reads are one batch; no app at the points asked: no read at all.
import type { Database } from "@scalius/database/client";
import type { FunctionCart, PluginRunPoint } from "@scalius/shared/plugins";
import { lineInputAnswers } from "@scalius/shared/plugins/function-reads";
import { presentmentPricingCurrency } from "@scalius/shared/presentment";
import { buildStorefrontTaxAllocationLineId, type TaxDiscountAllocationInput } from "../tax";
import {
  appCartMarketCountry,
  appliedDiscountClaims,
  discountCodeClaims,
  platformDiscountClasses,
  appLineTargets,
  buildAppFunctionCart,
  buyerAnswers,
  collectCheckoutRuleErrors,
  functionStoreCurrency,
  loadAppFunctionCartFacts,
  resolveAppDiscounts,
  wantsAppCart,
  type AppCartDestinationSource,
  type AppCartLineSource,
  type AppDiscountResolution,
  type DiscountCodeClaim,
  type CheckoutAppFunctionResult,
  type CheckoutAppFunctions,
  type CheckoutRuleError,
} from "./app-functions";
import { appCartFactIds } from "./app-reads";
import type { BundlePromotionInterplay } from "./bundle-discounts";
import type { StorefrontCartValidatedItem, StorefrontCartValidationResult } from "./cart-validation";

/** A line of the validated cart. */
export type AppCartItem = Pick<StorefrontCartValidatedItem,
  "index" | "cartKey" | "productId" | "variantId" | "productName" | "variantLabel" | "quantity" | "unitPriceMinor" | "properties" | "purchaseOptions" | "adjustments" | "isGiftCard"
> & {
  bundle: AppCartLineSource["bundle"];
  /** Its id to the apps; absent: its tax allocation line id. */
  lineId?: string;
};

export interface AppCartSource {
  /** The validated cart: its lines, currency, market and the buyer's segments that priced it. */
  cart: Pick<StorefrontCartValidationResult, "money" | "marketContext" | "pricingSegmentIds"> & { items: readonly AppCartItem[] };
  channel: FunctionCart["channel"];
  /** The signed-in buyer. */
  customerId?: string | null;
  /** Where it ships as far as it is known; null when nothing ships or nobody said. */
  destination: AppCartDestinationSource | null;
  /** The billing country: the market of an order that ships nothing. */
  billingCountry?: string | null;
  /** The codes the buyer entered. */
  discountCodes: readonly string[];
  attributes?: Record<string, string>;
  /** What the store's own discounts take off (or their pricing under way, which the facts are then read beside); absent before they are priced. */
  platform?: TaxDiscountAllocationInput | PromiseLike<TaxDiscountAllocationInput | undefined>;
}

export interface AppCart {
  source: AppCartSource;
  /** Each line's id, in the validated cart's order. */
  lineIds: string[];
  /** What the buyer chose and pays: a store kit is one line. */
  cart: FunctionCart;
  /** The goods that ship: a kit's items, each naming its kit; null when it could not be built. */
  shipped(): FunctionCart | null;
}

/** Where a priced delivery ships, as apps read it; null for a pickup or a cart that ships nothing. */
export function appCartDestinationOf(delivery: {
  fulfilment: { requiresShipping: boolean };
  address?: { countryCode?: string } | null;
  cityName: string | null;
  zoneName: string | null;
}): AppCartDestinationSource | null {
  return delivery.fulfilment.requiresShipping
    ? { country: delivery.address?.countryCode ?? null, city: delivery.cityName, zone: delivery.zoneName }
    : null;
}

const minorByLine = (allocation: TaxDiscountAllocationInput | undefined) =>
  new Map((allocation?.lines ?? []).map((line) => [line.lineId, line.amountMinor]));

/** The cart for the apps at these points; null when none runs there, or when it could not be built (a platform fault: checkout goes on without them). */
export async function readAppCart(
  db: Database,
  apps: CheckoutAppFunctions | undefined,
  points: readonly PluginRunPoint[],
  source: AppCartSource,
): Promise<AppCart | null> {
  const { items, money } = source.cart;
  if (!apps || items.length === 0 || !wantsAppCart(apps, points)) return null;
  const [facts, platform] = await Promise.all([
    loadAppFunctionCartFacts(db, {
      ...appCartFactIds(items),
      customerId: source.customerId,
      marketCountry: appCartMarketCountry(source.destination, source.billingCountry),
      market: source.cart.marketContext,
      apps,
      points,
      attributes: source.attributes,
      discountCodes: source.discountCodes,
      lineInputs: lineInputAnswers(items.map((item) => ({ properties: Object.fromEntries(buyerAnswers(item).map(({ key, value }) => [key, value])) }))),
    }),
    source.platform,
  ]);
  const lineIds = items.map((item) => item.lineId ?? buildStorefrontTaxAllocationLineId(item.index, item.variantId));
  const discounted = minorByLine(platform);
  const build = (kits: "line" | "items"): FunctionCart | null => {
    try {
      return buildAppFunctionCart({
        kits,
        currency: presentmentPricingCurrency(money),
        storeCurrency: functionStoreCurrency(money),
        channel: source.channel,
        segmentIds: source.cart.pricingSegmentIds,
        lines: items.map((item, position) => ({
          lineId: lineIds[position]!,
          productId: item.productId,
          variantId: item.variantId,
          title: item.variantLabel ? `${item.productName} (${item.variantLabel})` : item.productName,
          quantity: item.quantity,
          unitPriceMinor: item.unitPriceMinor,
          discountMinor: discounted.get(lineIds[position]!) ?? 0,
          properties: item.properties,
          purchaseOptions: (item.purchaseOptions ?? []).map((option) => option.id),
          bundle: item.bundle,
          adjustments: item.adjustments,
        })),
        facts,
        destination: source.destination,
        discountCodes: source.discountCodes,
        attributes: source.attributes,
      });
    } catch (error) {
      console.error(`[checkout] app cart could not be built: ${error instanceof Error ? error.name : "error"}`);
      return null;
    }
  };
  const cart = build("line");
  if (!cart) return null;
  return { source, lineIds, cart, shipped: () => (items.some((item) => item.bundle?.kit) ? build("items") : cart) };
}

/** The apps' rules the cart breaks (`cart.validate`), before an order has the buyer's contact. */
export async function checkStorefrontCartRules(apps: CheckoutAppFunctions | undefined, appCart: AppCart | null): Promise<CheckoutRuleError[]> {
  if (!appCart || !apps?.points.has("cart.validate")) return [];
  return appCartRuleErrors(apps, appCart, await apps.run("cart.validate", { cart: appCart.cart, contact: null }));
}

/** The apps' answers to `cart.validate`, by the cart's own lines. */
export function appCartRuleErrors(apps: CheckoutAppFunctions, appCart: AppCart, results: ReadonlyArray<CheckoutAppFunctionResult<"cart.validate">>): CheckoutRuleError[] {
  return collectCheckoutRuleErrors(results, appLineTargets(appCart.source.cart.items, appCart.lineIds), apps);
}

/** The store's own discounts and the delivery charge the apps' discounts stack on. */
export interface AppDiscountBase {
  allocation: TaxDiscountAllocationInput | undefined;
  /** The classes the store's discounts applied in (`platformDiscountClasses`). */
  classes: NonNullable<Parameters<typeof resolveAppDiscounts>[0]["platformClasses"]>;
  shippingMinor: number;
  /** Codes the apps gave out for a store discount, which `allocation` was priced with. */
  appliedClaims?: readonly DiscountCodeClaim[];
}

/** The apps' discounts stacked on the store's (`resolveAppDiscounts`), for the cart's own lines. */
export function resolveAppCartDiscounts(
  apps: CheckoutAppFunctions,
  appCart: AppCart,
  results: ReadonlyArray<CheckoutAppFunctionResult<"checkout.discounts">>,
  base: AppDiscountBase,
): AppDiscountResolution {
  const { cart, discountCodes } = appCart.source;
  const platformLines = minorByLine(base.allocation);
  return resolveAppDiscounts({
    currencyCode: cart.money.currencyCode,
    priceIncrementMinor: cart.money.incrementMinor,
    lines: cart.items.map((item, position) => ({
      lineId: appCart.lineIds[position]!,
      grossMinor: item.unitPriceMinor * item.quantity,
      platformDiscountMinor: platformLines.get(appCart.lineIds[position]!) ?? 0,
      giftCard: item.isGiftCard,
      ...(item.bundle?.kit && item.bundle.id ? { kit: item.bundle.id } : {}),
    })),
    shippingMinor: base.shippingMinor,
    platformShippingDiscountMinor: base.allocation?.shippingMinor ?? 0,
    submittedCodes: discountCodes,
    results,
    platformClasses: base.classes,
    ...(base.appliedClaims ? { appliedClaims: base.appliedClaims } : {}),
    apps,
  });
}

/**
 * The apps' discounts before checkout (the cart check's, a buyer agent's
 * cart), stacked the way checkout stacks them; the quote is authoritative.
 * `withClaims` prices the store's discounts again with codes the apps gave out
 * for them; the caller keeps that quote as its own. Null when no app gives
 * discounts.
 */
export async function previewStorefrontAppDiscounts(
  apps: CheckoutAppFunctions | undefined,
  appCart: AppCart | null,
  { withClaims, ...base }: AppDiscountBase & { withClaims: (claims: readonly DiscountCodeClaim[]) => Promise<BundlePromotionInterplay> },
): Promise<AppDiscountResolution | null> {
  if (!appCart || !apps?.points.has("checkout.discounts")) return null;
  const results = await apps.run("checkout.discounts", { cart: appCart.cart });
  const claims = discountCodeClaims(results, appCart.source.discountCodes);
  const claimed = claims.length > 0 ? await withClaims(claims) : null;
  return resolveAppCartDiscounts(apps, appCart, results, claimed
    ? { ...base, allocation: claimed.allocation, classes: platformDiscountClasses(claimed), appliedClaims: appliedDiscountClaims(claims, claimed.discount) }
    : base);
}
