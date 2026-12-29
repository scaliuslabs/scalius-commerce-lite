// The storefront checkout price: platform discounts (promotions or bundles),
// then the apps' checkout functions, then tax. One function for the tax
// quote the buyer reviews and the order checkout prepares, so the reviewed
// total is the committed total (the quote fingerprint fences the two).
//
// With no active app implementing a point, this is exactly the platform
// pricing: no extra read and no app call.
import type { Database } from "@scalius/database/client";
import { PLUGIN_EXTENSION_RUN, type FunctionCart, type FunctionContact } from "@scalius/shared/plugins";
import type { AppProviders } from "../../integrations/provider-port";
import { fromMinor } from "@scalius/shared/money";
import type { PricingCurrency } from "@scalius/shared/currency-policy";
import { presentmentPricingCurrency, shopPresentment, type PresentmentMoney } from "@scalius/shared/presentment";
import { ValidationError } from "@scalius/core/errors";
import { quoteStorefrontDiscount, type StorefrontDiscountQuote } from "../promotions";
import {
  buildStorefrontTaxAllocationLineId,
  calculateStorefrontTaxQuote,
  readStorefrontTaxAuthority,
  taxAddressSource,
  taxDestinationCountries,
  type StorefrontTaxAuthoritySnapshot,
  type TaxExemption,
  type TaxQuote,
} from "../tax";
import { DELIVERY_HIERARCHY_COUNTRY } from "@scalius/shared/markets";
import { DEFAULT_SHIPPING_PROFILE_ID, DELIVERY_RATE_UNAVAILABLE_REASON, deliveryRateInCurrency, destinationCountry, listDeliveryRatesForDestination, priceDeliveryOption, type DeliveryRateRow } from "../delivery";
import { BUILT_IN_PAYMENT_PROVIDERS, COD_LABEL, NET_TERMS_LABEL, NET_TERMS_PAYMENT_METHOD, type PaymentProviders } from "../payments";
import { GIFT_CARD_PAYMENT_METHOD } from "../gift-cards";
import { NO_PAYMENT_METHOD, type OrderPaymentKind } from "@scalius/shared/order-payment-methods";
import type { StorefrontOrderShippingMethodSnapshot } from "../orders";
import { resolveBundlePromotionInterplay, type BundlePromotionInterplay } from "./bundle-discounts";
import { deliveryShippingLines, type StorefrontCartValidationResult } from "./cart-validation";
import { readCheckoutCopy } from "./store-copy";
import { appCartDestinationOf, appCartRuleErrors, readAppCart, resolveAppCartDiscounts } from "./app-cart";
import {
  applyAppPaymentMethodOperations,
  applyAppShippingRateOperations,
  APP_COMMITS_CONFLICT_REASON,
  CHECKOUT_APP_UNAVAILABLE_REASON,
  CHECKOUT_RULES_FAILED_REASON,
  checkoutAppObjectCommits,
  combineDiscountAllocations,
  appliedDiscountClaims,
  discountCodeClaims,
  platformDiscountClasses,
  resolveAppCharges,
  resolveAppDeposit,
  type AppliedAppDiscount,
  type AppliedOrderCharge,
  type AppObjectCommit,
  type DiscountCodeClaim,
  type CheckoutAppFunctions,
  type CheckoutPaymentMethodOption,
  type CheckoutRateOption,
  type CheckoutRuleError,
  PAYMENT_METHOD_UNAVAILABLE_REASON,
} from "./app-functions";

/** The delivery facts pricing needs (a delivery preflight result has them). */
export interface CheckoutPricingDelivery {
  rateRows?: DeliveryRateRow[];
  /** The options read with the chosen one (shop currency); see `StorefrontDeliveryPreflightResult.offeredRows`. */
  offeredRows?: DeliveryRateRow[];
  /** What each shipping profile pays of `shippingMinor`. */
  shippingShares?: Array<{ profileId: string; amountMinor: number }>;
  kind: "delivery" | "pickup" | null;
  shippingMinor: number;
  shippingMethod: StorefrontOrderShippingMethodSnapshot | null;
  cityName: string | null;
  zoneName: string | null;
  areaName: string | null;
  /** A delivery rate's destination (its zone holds the rate); null for pickup or nothing physical. */
  address: {
    countryCode?: string;
    city: string | null;
    zone: string | null;
    area: string | null;
    adminArea?: string | null;
    postalCode?: string | null;
  } | null;
  fulfilment: { requiresShipping: boolean };
}

export interface StorefrontCheckoutPricingInput {
  cartValidation: Pick<StorefrontCartValidationResult, "items" | "subtotalMinor" | "hasFreeDeliveryProduct" | "pricingSegmentIds" | "marketContext"> & {
    /** The cart's currency (its market's): every amount is priced in it (MARKETS-DESIGN step 6). */
    money?: PresentmentMoney;
  };
  delivery: CheckoutPricingDelivery;
  discountCodes: readonly string[];
  attributes?: Record<string, string>;
  /** How the buyer pays, for the apps that price by it; absent or null: not chosen yet. */
  paymentMethod?: CheckoutPricedMethod | null;
  customerId?: string | null;
  /** The signed-in account whose segments may unlock segment-limited promotions (never a guest). */
  segmentCustomerId?: string | null;
  /**
   * The signed-in account's tax exemption (`segmentCustomerId`'s, read with
   * its session): its order pays no tax. Ignored without that account.
   */
  taxExemption?: TaxExemption | null;
  /**
   * The buyer's contact as the order keeps it, for cart.validate's
   * `contact` (each app sees only the fields its scopes reveal). Absent on
   * quotes and cart checks: apps then read null.
   */
  contact?: FunctionContact | null;
  /**
   * The shop currency at the store's price increment. A cart priced in a
   * market's own currency (`cartValidation.money`) prices in that currency at
   * its increment instead.
   */
  currency: PricingCurrency;
  taxAuthority?: StorefrontTaxAuthoritySnapshot;
  apps?: CheckoutAppFunctions;
  /** The request's app providers: an app tax provider is asked through them (none: it fails closed). */
  appProviders?: AppProviders;
  channel: FunctionCart["channel"];
  /**
   * Where tax regions locate the billing address of an order that ships
   * nothing (`taxAddressSource`): its country, admin area code and postal
   * code. Ignored for an order that ships (taxed at its shipping address)
   * and for pickup (taxed where it is collected).
   */
  billing?: { countryCode: string; adminArea: string | null; postalCode: string | null } | null;
  /** The buyer's destination, to list the options a shipping-rates app may adjust. */
  location?: {
    countryCode?: string | null;
    city?: string | null;
    zone?: string | null;
    area?: string | null;
    adminArea?: string | null;
    postalCode?: string | null;
  } | null;
}

/** The payment method an order is priced for, as `cart.paymentMethod` is read from it. */
export interface CheckoutPricedMethod {
  id: string;
  kind: OrderPaymentKind;
  /**
   * The store's advance on this order, in its currency: what is above it is
   * cash at the door. Null or 0: none is taken.
   */
  advanceMinor?: number | null;
}

export interface StorefrontCheckoutPricing {
  /** Tax allocation line id per validated item, in cart order. */
  lineIds: string[];
  /** The platform discount (promotions; none when bundles won), codes an app answers to removed from `rejectedCodes`. */
  discount: StorefrontDiscountQuote;
  /**
   * The typed codes' verdict before the bundle interplay: what an order
   * asserts (`assertDiscountCodesApplied`), so a code the bundle saving beat
   * is still a valid code.
   */
  typedCodes: StorefrontDiscountQuote;
  bundleDiscountMinor: number;
  bundleLines: BundlePromotionInterplay["bundleLines"];
  appDiscounts: AppliedAppDiscount[];
  /** Record writes the order commits for its apps: every cart.validate hold and the applied discounts' writes. */
  appObjectCommits: AppObjectCommit[];
  /** The delivery charge before discounts (an app may have priced the chosen rate). */
  shippingMinor: number;
  /** The chosen rate as the buyer sees it (an app may have renamed or priced it). */
  shippingMethod: StorefrontOrderShippingMethodSnapshot | null;
  taxQuote: TaxQuote;
  /**
   * The store's own country (its default location's, the tax origin): where
   * a pickup or an order that ships nothing is handed over
   * (`paymentCountryOf`). Null: no active default location.
   */
  storeCountryCode: string | null;
  /** An app at a pricing point uses the payment method: another method is another price. */
  usesPaymentMethod: boolean;
  /** App rules the cart breaks: checkout is blocked while any remain. */
  ruleErrors: CheckoutRuleError[];
  /** The delivery options to show when an app changed them; null when none did. */
  shippingRates: CheckoutRateOption[] | null;
  /** The cart apps saw; null when no app implements a cart point. */
  appCart: FunctionCart | null;
}

/** Delivery options in the decimal HTTP contract (refusal details and the quote). */
export function presentCheckoutRateOptions(rates: readonly CheckoutRateOption[], decimalPlaces: number) {
  return rates.map((rate) => ({
    id: rate.rateId,
    name: rate.name,
    kind: rate.kind,
    amount: fromMinor(rate.amountMinor, decimalPlaces),
    amountMinor: rate.amountMinor,
  }));
}

async function listRateOptions(
  db: Database,
  input: StorefrontCheckoutPricingInput,
): Promise<CheckoutRateOption[]> {
  // The destination's zone decides the delivery options (MARKETS-DESIGN step 3b).
  const source = input.delivery.address ?? input.location ?? null;
  const country = destinationCountry(source);
  // Bangladesh needs its city; another country is a destination by itself.
  const hasDestination = country === DELIVERY_HIERARCHY_COUNTRY ? Boolean(source?.city?.trim()) : Boolean(source);
  const money = input.cartValidation.money;
  const rows = (input.delivery.rateRows ?? input.delivery.offeredRows ?? await listDeliveryRatesForDestination(db, hasDestination
    ? {
      countryCode: country,
      city: source?.city,
      zone: source?.zone,
      area: source?.area,
      adminArea: source?.adminArea,
      postalCode: source?.postalCode,
    }
    : null)).map((row) => deliveryRateInCurrency(row, money));
  const lines = deliveryShippingLines(input.cartValidation.items);
  return rows
    // Without a destination only pickup is offered; apps adjust what the buyer can choose.
    .filter((row) => (hasDestination || row.kind === "pickup") && (!row.rateSource || row.rateSource === "flat" || row.rateCurrency !== undefined))
    .flatMap((row) => {
      // Each shipping profile's share (`priceDeliveryOption`); an option a
      // profile's rates refuse for these lines is not offered.
      const charge = priceDeliveryOption(row, lines);
      if (!charge) return [];
      return [{
        rateId: row.id,
        name: row.name.trim(),
        kind: row.kind === "pickup" ? "pickup" as const : "delivery" as const,
        amountMinor: charge.chargeMinor,
        baseAmountMinor: charge.baseMinor,
        waived: charge.waived,
        shares: charge.shares.map(({ profileId, baseMinor, waived }) => ({ profileId, baseMinor, waived })),
      }];
    });
}

/**
 * Whether profile pricing can make this cart's option charges differ from
 * the options' own fees (a profile's rates behind an option, or a line in a
 * profile other than the default): the quote then lists each option's
 * charge for this cart, so the storefront shows what the buyer pays.
 */
function cartUsesShippingProfiles(input: StorefrontCheckoutPricingInput, rows: readonly DeliveryRateRow[] | undefined): boolean {
  return (rows ?? []).some((row) => (row.profileRates?.length ?? 0) > 0)
    || input.cartValidation.items.some((item) => item.fulfillmentKind === "physical" && !item.isGiftCard
      && ((item.shippingProfileId ?? DEFAULT_SHIPPING_PROFILE_ID) !== DEFAULT_SHIPPING_PROFILE_ID || item.freeDelivery === true));
}

/** A validated line as promotions read it. */
type PromotionLineSource = Pick<StorefrontCartValidationResult["items"][number], "index" | "productId" | "variantId" | "unitPriceMinor" | "quantity" | "isGiftCard" | "bundle">;

/**
 * The cart's lines as the store's promotions read them, by tax allocation
 * line id: what each line is charged, and for a kit's line the kit it was
 * bought as (`pricedAs`: promotions judge the kit, its product and SKU, its
 * quantity, at its price). Gift cards are
 * marked (outside every promotion). One builder for the quote, the order,
 * the agent quote and the cart's discount preview.
 */
export function promotionCartLines(items: readonly PromotionLineSource[]) {
  return items.map((item) => ({
    id: buildStorefrontTaxAllocationLineId(item.index, item.variantId),
    productId: item.productId,
    variantId: item.variantId,
    unitPriceMinor: item.unitPriceMinor,
    quantity: item.quantity,
    // Gift-card lines are outside every promotion (§4.2).
    ...(item.isGiftCard ? { giftCard: true } : {}),
    ...(item.bundle?.kit && item.bundle.parent && item.bundle.units
      ? { pricedAs: { id: item.bundle.id, ...item.bundle.parent, quantity: item.bundle.units } }
      : {}),
  }));
}

/**
 * The store's own discounts on a priced cart: its promotions and codes, then
 * quantity bundles, whichever saves more (`resolveBundlePromotionInterplay`).
 * The one authority the checkout price, the agent quote and the cart's
 * discount preview call.
 */
export async function quotePlatformDiscount(
  db: Database,
  input: {
    items: readonly (PromotionLineSource & { bundleDiscountMinor?: number })[];
    currency: { code: string; priceIncrementMinor: number };
    money?: PresentmentMoney;
    codes: readonly string[];
    customerId?: string | null;
    segmentCustomerId?: string | null;
    shippingMinor: number;
    shippingShares?: Array<{ profileId: string; amountMinor: number }>;
    shippingKnown?: boolean;
    /** Typed codes apps gave out for a store discount (`discountCodeClaims`). */
    claims?: readonly DiscountCodeClaim[];
  },
): Promise<{ typed: StorefrontDiscountQuote; lineIds: string[] } & BundlePromotionInterplay> {
  const lines = promotionCartLines(input.items);
  const discount = await quoteStorefrontDiscount(db, {
    codes: [...input.codes],
    ...(input.claims?.length ? { claims: input.claims } : {}),
    customerId: input.customerId,
    segmentCustomerId: input.segmentCustomerId ?? null,
    ...(input.shippingKnown === undefined ? {} : { shippingKnown: input.shippingKnown }),
    cart: {
      currencyCode: input.currency.code,
      priceIncrementMinor: input.currency.priceIncrementMinor,
      // Shop-currency amounts of a promotion convert at the locked rate (Shopify).
      ...(input.money && input.money.currencyCode !== input.money.shopCurrencyCode ? { money: input.money } : {}),
      lines,
      shippingAmountMinor: input.shippingMinor,
      ...(input.shippingShares ? { shippingShares: input.shippingShares } : {}),
    },
  });
  // Promotions or quantity bundles price the order, never both (bundle-discounts.ts).
  return {
    typed: discount,
    lineIds: lines.map((line) => line.id),
    ...resolveBundlePromotionInterplay(
      input.items.map((item, position) => ({
        lineId: lines[position]!.id,
        unitPriceMinor: item.unitPriceMinor,
        quantity: item.quantity,
        bundleDiscountMinor: item.bundleDiscountMinor ?? 0,
      })),
      discount,
    ),
  };
}

export async function priceStorefrontCheckout(
  db: Database,
  input: StorefrontCheckoutPricingInput,
): Promise<StorefrontCheckoutPricing> {
  const { cartValidation, delivery } = input;
  // The cart's currency prices everything (promotions, apps, tax).
  const money = cartValidation.money ?? shopPresentment(input.currency);
  const currency = presentmentPricingCurrency(money);
  const apps = input.apps;
  const lineIds = cartValidation.items.map((item) => buildStorefrontTaxAllocationLineId(item.index, item.variantId));

  let claims: DiscountCodeClaim[] = [];
  const platformPricing = (shippingMinor: number, shippingShares?: Array<{ profileId: string; amountMinor: number }>) => quotePlatformDiscount(db, {
    claims,
    items: cartValidation.items,
    currency: { code: currency.code, priceIncrementMinor: currency.priceIncrementMinor },
    money,
    codes: input.discountCodes,
    customerId: input.customerId,
    segmentCustomerId: input.segmentCustomerId ?? null,
    shippingMinor,
    shippingShares,
  });

  let shippingMinor = delivery.shippingMinor;
  let shippingMethod = delivery.shippingMethod;
  let shippingShares = delivery.shippingShares;
  let platform = await platformPricing(shippingMinor, shippingShares);
  let appDiscounts: AppliedAppDiscount[] = [];
  let appObjectCommits: AppObjectCommit[] = [];
  let claimedCodes: string[] = [];
  let ruleErrors: CheckoutRuleError[] = [];
  // Carrier quotes, and carts that shipping profiles price, list each option's
  // charge for this cart; otherwise the options' own fees are what the buyer pays.
  let shippingRates: CheckoutRateOption[] | null = delivery.rateRows || (delivery.kind !== null && cartUsesShippingProfiles(input, delivery.offeredRows))
    ? await listRateOptions(db, input)
    : null;
  const wantsRates = Boolean(apps?.points.has("checkout.shipping_rates")) && delivery.kind !== null && shippingMethod !== null;
  const [appCart, rateOptions] = await Promise.all([
    readAppCart(db, apps, ["cart.validate", "checkout.discounts", "checkout.shipping_rates", "checkout.payment_methods", "checkout.charges", "checkout.deposit", PLUGIN_EXTENSION_RUN], {
      cart: { ...cartValidation, money },
      channel: input.channel,
      customerId: input.customerId,
      destination: appCartDestinationOf(delivery),
      // An order that ships nothing is placed in its billing country, where it is taxed.
      billingCountry: input.billing?.countryCode,
      discountCodes: input.discountCodes,
      attributes: input.attributes,
      platform: platform.allocation,
    }),
    wantsRates ? listRateOptions(db, input) : Promise.resolve([] as CheckoutRateOption[]),
  ]);

  let charges: AppliedOrderCharge[] = [];
  if (apps && appCart) {
    const { cart } = appCart;
    const subtotalMinor = cartValidation.items.reduce((sum, item) => sum + item.unitPriceMinor * item.quantity, 0);
    // The method, only for the points that may price by it: every other point's cart is one whatever the buyer picks.
    const payingCart = (): FunctionCart => {
      const method = apps.usesPaymentMethod ? input.paymentMethod : null;
      if (!method) return cart;
      return { ...cart, paymentMethod: {
        id: method.id,
        kind: method.kind,
        cashOnDelivery: method.kind === "cash_on_delivery" || (method.kind === "online" && (method.advanceMinor ?? 0) > 0),
      } };
    };
    // Delivery reads the goods that ship; every other point what the buyer chose and pays.
    const shipped = wantsRates && rateOptions.length > 0 ? appCart.shipped() : null;
    // One wave of app calls: every point sees the same cart.
    const [validations, discounts, rates] = await Promise.all([
      apps.points.has("cart.validate") ? apps.run("cart.validate", { cart, contact: input.contact ?? null }) : Promise.resolve([]),
      apps.points.has("checkout.discounts") ? apps.run("checkout.discounts", { cart: payingCart() }) : Promise.resolve([]),
      shipped
        ? apps.run("checkout.shipping_rates", {
          cart: shipped,
          rates: rateOptions.slice(0, 50).map((rate) => ({ rateId: rate.rateId, name: rate.name.slice(0, 80), amountMinor: rate.amountMinor, kind: rate.kind })),
        })
        : Promise.resolve([]),
    ]);
    ruleErrors = appCartRuleErrors(apps, appCart, validations);
    // Codes the apps gave out for a store discount: price the store's discounts again, now with them.
    claims = discountCodeClaims(discounts, input.discountCodes);
    if (claims.length > 0) platform = await platformPricing(shippingMinor, shippingShares);

    if (rates.length > 0 && shippingMethod) {
      const adjusted = applyAppShippingRateOperations(rateOptions, rates, currency.priceIncrementMinor, apps);
      if (adjusted.changed) {
        shippingRates = adjusted.rates;
        const chosen = adjusted.rates.find((rate) => rate.rateId === shippingMethod!.id);
        if (!chosen && rateOptions.some((rate) => rate.rateId === shippingMethod!.id)) {
          throw new ValidationError(
            "This delivery option isn't available for this order. Choose another delivery option.",
            { reason: DELIVERY_RATE_UNAVAILABLE_REASON, shippingRates: presentCheckoutRateOptions(adjusted.rates, currency.decimalPlaces) },
          );
        }
        if (chosen) {
          shippingMethod = {
            ...shippingMethod,
            name: chosen.name,
            baseAmountMinor: chosen.baseAmountMinor,
            feeWaived: chosen.waived,
          };
          if (chosen.amountMinor !== shippingMinor) {
            shippingMinor = chosen.amountMinor;
            shippingShares = chosen.shares
              ? chosen.shares.map((share) => ({ profileId: share.profileId, amountMinor: share.waived ? 0 : share.baseMinor }))
              : undefined;
            // Delivery discounts follow the charge the buyer now pays.
            platform = await platformPricing(shippingMinor, shippingShares);
          }
        }
      }
    }

    if (discounts.length > 0) {
      const resolution = resolveAppCartDiscounts(apps, appCart, discounts, {
        allocation: platform.allocation,
        classes: platformDiscountClasses(platform),
        shippingMinor,
        appliedClaims: appliedDiscountClaims(claims, platform.discount),
      });
      appDiscounts = resolution.applied;
      appObjectCommits = resolution.commits;
      claimedCodes = resolution.claimedCodes;
    }
    // Every app's holds (cart.validate `commit`) go with the order, beside the applied discounts' writes.
    const commits = checkoutAppObjectCommits(validations, appObjectCommits, apps);
    if (!commits) {
      throw new ValidationError(await readCheckoutCopy(db, "checkoutAppUnavailableText"), { reason: CHECKOUT_APP_UNAVAILABLE_REASON, conflict: APP_COMMITS_CONFLICT_REASON });
    }
    appObjectCommits = commits;
    // Last, once the goods, the discounts and the delivery are known: a share is of what they come to.
    if (apps.points.has("checkout.charges")) {
      const discountMinor = offMinor(combineDiscountAllocations(platform.allocation, appDiscounts));
      const dueMinor = Math.max(0, subtotalMinor + shippingMinor - discountMinor);
      charges = resolveAppCharges(
        await apps.run("checkout.charges", { cart: payingCart(), discountMinor, shippingMinor, dueMinor }),
        { money, fx: null },
      );
    }
  }

  // A code only an app answers to is not "not found" any more.
  const withoutClaimed = (quote: StorefrontDiscountQuote): StorefrontDiscountQuote => claimedCodes.length > 0
    ? {
      ...quote,
      rejectedCodes: quote.rejectedCodes.filter((rejection) =>
        !(rejection.reason === "not_found" && claimedCodes.includes(rejection.code.trim().toUpperCase()))),
    }
    : quote;
  const discount = withoutClaimed(platform.discount);

  // The taxed address (Shopify's rule): the shipping address of an order
  // that ships; the billing address of one that ships nothing; else (pickup,
  // or no billing address) where the store ships from.
  const addressSource = taxAddressSource({
    deliveryKind: delivery.fulfilment.requiresShipping ? "delivery" : delivery.kind === "pickup" ? "pickup" : null,
    hasBillingAddress: Boolean(input.billing?.countryCode),
  });
  const taxAddress = addressSource === "shipping" ? delivery.address : null;
  const billing = addressSource === "billing" ? input.billing! : null;
  const taxQuoteInput = {
    // Inclusion follows the prices' retained market; jurisdiction follows
    // the final components' destination, even when an app changed fulfilment.
    pricingMarketCountry: cartValidation.marketContext?.country,
    destination: {
      city: taxAddress?.city ?? null,
      zone: taxAddress?.zone ?? null,
      area: taxAddress?.area ?? null,
      cityName: delivery.cityName,
      zoneName: delivery.zoneName,
      areaName: delivery.areaName,
      ...(taxAddress ? {
        countryCode: destinationCountry(taxAddress),
        adminArea: taxAddress.adminArea ?? null,
        postalCode: taxAddress.postalCode ?? null,
      } : {}),
      ...(billing ? {
        countryCode: billing.countryCode,
        adminArea: billing.adminArea,
        postalCode: billing.postalCode,
      } : {}),
    },
    ...(billing ? { addressSource: "billing" as const } : {}),
    lines: cartValidation.items.map((item, position) => ({
      lineId: lineIds[position]!,
      productId: item.productId,
      variantId: item.variantId,
      unitPriceMinor: item.unitPriceMinor,
      quantity: item.quantity,
      taxClassId: item.taxClassId,
      // A gift card is money, not a taxable sale (§4.2).
      ...(item.isGiftCard ? { taxExempt: true } : {}),
    })),
    shippingMinor,
    ...(charges.length > 0 ? { charges } : {}),
    // Tax follows every discount: the platform's and the apps'.
    promotionDiscountAllocation: combineDiscountAllocations(platform.allocation, appDiscounts),
    currency,
    // The signed-in buyer (and their tax exemption); a guest is never exempt.
    customer: input.segmentCustomerId ? { id: input.segmentCustomerId, exemption: input.taxExemption ?? null } : null,
  };
  // The authority read once: the quote's, and the store's country it carries.
  const taxAuthority = input.taxAuthority
    ?? await readStorefrontTaxAuthority(db, taxDestinationCountries(taxQuoteInput.destination));
  const taxQuote = await calculateStorefrontTaxQuote(db, taxQuoteInput, taxAuthority, { apps: input.appProviders });

  return {
    lineIds,
    discount,
    typedCodes: withoutClaimed(platform.typed),
    bundleDiscountMinor: platform.bundleDiscountMinor,
    bundleLines: platform.bundleLines,
    appDiscounts,
    appObjectCommits,
    shippingMinor,
    shippingMethod,
    taxQuote,
    storeCountryCode: taxAuthority.originCountry,
    usesPaymentMethod: apps?.usesPaymentMethod === true,
    ruleErrors,
    shippingRates,
    appCart: appCart?.cart ?? null,
  };
}

/** What an allocation takes off, goods and delivery together. */
const offMinor = (allocation: ReturnType<typeof combineDiscountAllocations>) =>
  (allocation?.lines ?? []).reduce((sum, line) => sum + line.amountMinor, allocation?.shippingMinor ?? 0);

/** What an order comes to without its charges: goods, delivery and their tax, after every discount. */
const beforeChargesMinor = ({ totalMinor, charges = [] }: TaxQuote) => totalMinor - charges.reduce((sum, charge) => sum + charge.totalMinor, 0);

/** What the gift cards of a priced order pay, as `quoteStorefrontGiftCardTender` answers it. */
type QuoteTender<Tender> = (taxQuote: TaxQuote) => Promise<Tender>;

/**
 * The price for the method the buyer pays with, with the gift cards that pay
 * part of it: one rule for the quote and the order, whatever the method moves.
 * Nothing left to pay is priced as such, never for a method nobody uses: cards
 * that cover the order priced for a gift card, or an order whose only cost
 * would be a charge for its method, take no cash fee and no bKash discount.
 * Without an app that prices by the method this is one price and one tender.
 *
 * An app's deposit (`checkout.deposit`) is asked last, of the whole total: it
 * splits the price and never moves it. Its rest is not cash, so a price made
 * for the store's advance is made again without it, and the deposit asked of
 * that one. With gift cards, or nothing to pay, none is asked.
 */
export async function priceStorefrontCheckoutForMethod<Tender extends { appliedTotalMinor: number; amountDueMinor: number }>(
  db: Database,
  input: StorefrontCheckoutPricingInput,
  tender: QuoteTender<Tender>,
): Promise<{ pricing: StorefrontCheckoutPricing; giftCardTender: Tender; appDepositMinor: number | null }> {
  const priced = await priceForMethod(db, input, tender);
  const appDepositMinor = await askAppDeposit(input, priced);
  if (appDepositMinor === null || !(input.paymentMethod?.advanceMinor && priced.pricing.usesPaymentMethod)) return { ...priced, appDepositMinor };
  const later = await priceForMethod(db, { ...input, paymentMethod: { ...input.paymentMethod, advanceMinor: null } }, tender);
  return { ...later, appDepositMinor: await askAppDeposit(input, later) };
}

/** What the apps ask now of the priced order; null: all of it. */
async function askAppDeposit(
  { apps, cartValidation, currency }: StorefrontCheckoutPricingInput,
  { pricing, giftCardTender }: { pricing: StorefrontCheckoutPricing; giftCardTender: { appliedTotalMinor: number } },
): Promise<number | null> {
  const { totalMinor } = pricing.taxQuote;
  if (!apps?.points.has("checkout.deposit") || !pricing.appCart || giftCardTender.appliedTotalMinor > 0 || totalMinor === 0) return null;
  const results = await apps.run("checkout.deposit", { cart: pricing.appCart, totalMinor });
  return resolveAppDeposit(results, totalMinor, { money: cartValidation.money ?? shopPresentment(currency), fx: null });
}

async function priceForMethod<Tender extends { appliedTotalMinor: number; amountDueMinor: number }>(
  db: Database,
  input: StorefrontCheckoutPricingInput,
  tender: QuoteTender<Tender>,
): Promise<{ pricing: StorefrontCheckoutPricing; giftCardTender: Tender }> {
  const priceFor = async (paymentMethod: CheckoutPricedMethod | null) => {
    const pricing = await priceStorefrontCheckout(db, { ...input, paymentMethod });
    return { pricing, giftCardTender: await tender(pricing.taxQuote) };
  };
  let chosen = await priceFor(input.paymentMethod ?? null);
  if (!chosen.pricing.usesPaymentMethod) return chosen;
  const advanceMinor = input.paymentMethod?.advanceMinor ?? 0;
  if (advanceMinor > 0) {
    const paidWhole = () => priceFor({ ...input.paymentMethod!, advanceMinor: null });
    // No advance is taken beside gift cards (`orderDue`): the rest is not cash.
    if (chosen.giftCardTender.appliedTotalMinor > 0) chosen = await paidWhole();
    // Priced as an advance whose rest is cash. When its charges alone reach past the advance, it is one only if the
    // order without the cash fee still does: a fee never makes itself due.
    else if (beforeChargesMinor(chosen.pricing.taxQuote) <= advanceMinor) {
      const whole = await paidWhole();
      if (whole.pricing.taxQuote.totalMinor <= advanceMinor) chosen = whole;
    }
  }
  const settledBy = async (id: typeof GIFT_CARD_PAYMENT_METHOD | typeof NO_PAYMENT_METHOD) =>
    input.paymentMethod?.id === id ? chosen : priceFor({ id, kind: id });
  if (chosen.giftCardTender.appliedTotalMinor > 0) {
    // Cards pay all of it only at the price without the method's own charge or discount.
    const byCard = await settledBy(GIFT_CARD_PAYMENT_METHOD);
    if (byCard.giftCardTender.amountDueMinor === 0 || chosen.giftCardTender.amountDueMinor === 0) return byCard;
    return chosen;
  }
  const { totalMinor } = chosen.pricing.taxQuote;
  if (beforeChargesMinor(chosen.pricing.taxQuote) > 0) return chosen;
  const free = await settledBy(NO_PAYMENT_METHOD);
  return free.pricing.taxQuote.totalMinor === 0 || totalMinor === 0 ? free : chosen;
}

/** The refusal when app rules block checkout (quote and order alike). */
export function assertNoCheckoutRuleErrors(ruleErrors: readonly CheckoutRuleError[], details: Record<string, unknown> = {}): void {
  if (ruleErrors.length === 0) return;
  throw new ValidationError(
    ruleErrors.length === 1 && ruleErrors[0]!.index === null
      ? ruleErrors[0]!.message
      : "Some items in your cart need attention.",
    { ...details, reason: CHECKOUT_RULES_FAILED_REASON, ruleErrors },
  );
}

/** A payment method's buyer-facing name (the gateway's checkout name; cash on delivery; the invoice). */
export function checkoutPaymentMethodName(methodId: string, providers: PaymentProviders = BUILT_IN_PAYMENT_PROVIDERS): string {
  if (methodId === "cod") return COD_LABEL;
  if (methodId === NET_TERMS_PAYMENT_METHOD) return NET_TERMS_LABEL;
  return providers.get(methodId)?.checkoutName?.trim() || methodId;
}

/**
 * The payment methods to offer after the apps (`checkout.payment_methods`):
 * the methods checkout already allows, narrowed, renamed and reordered.
 * `changed` is false when no app changed anything (then show the list as is).
 * A `gated` method (net terms whose merchant lets apps decide, an app's own
 * deferred method) is shown only when an app allows it (an app's method:
 * its own app); with no app answering it stays hidden.
 */
export async function resolveAppPaymentMethods(
  apps: CheckoutAppFunctions | undefined,
  cart: FunctionCart | null,
  methodIds: readonly string[],
  providers: PaymentProviders = BUILT_IN_PAYMENT_PROVIDERS,
  gated: ReadonlySet<string> = NO_GATED_METHODS,
): Promise<{ methods: CheckoutPaymentMethodOption[]; changed: boolean }> {
  const methods = [...new Set(methodIds)].map((methodId) => ({ methodId, name: checkoutPaymentMethodName(methodId, providers) }));
  if (!apps?.points.has("checkout.payment_methods") || !cart || methods.length === 0) {
    return { methods: methods.filter((method) => !gated.has(method.methodId)), changed: false };
  }
  const results = await apps.run("checkout.payment_methods", {
    cart,
    methods: methods.slice(0, 20).map((method) => ({
      methodId: method.methodId.slice(0, 128),
      name: method.name.slice(0, 80),
      ...(gated.has(method.methodId) ? { gated: true as const } : {}),
    })),
  });
  return applyAppPaymentMethodOperations(methods, results, apps, gated);
}

const NO_GATED_METHODS: ReadonlySet<string> = new Set();

/** Order placement: an app may have hidden the chosen method for this cart. Gift cards are tender, never hidden. */
export async function assertStorefrontAppPaymentMethod(
  apps: CheckoutAppFunctions | undefined,
  cart: FunctionCart | null,
  chosen: string,
  methodIds: readonly string[],
  providers: PaymentProviders = BUILT_IN_PAYMENT_PROVIDERS,
  /** Methods an app must allow (gated net terms, app deferred methods); the chosen one is refused unless one did. */
  gated: ReadonlySet<string> = NO_GATED_METHODS,
): Promise<void> {
  if (chosen === GIFT_CARD_PAYMENT_METHOD || !methodIds.includes(chosen)) return;
  const { methods, changed } = await resolveAppPaymentMethods(apps, cart, methodIds, providers, gated);
  if ((changed || gated.has(chosen)) && !methods.some((method) => method.methodId === chosen)) {
    throw new ValidationError(
      "This payment method isn't available for this order. Choose another.",
      { reason: PAYMENT_METHOD_UNAVAILABLE_REASON },
    );
  }
}

/**
 * The rate a quote in a market's own currency converts shop amounts at
 * (MARKETS-DESIGN step 6), for the buyer to see: the shop currency, the rate
 * (presentment units per shop unit), when it was set and until when an order
 * placed now keeps it. Null for a shop-currency quote.
 */
export function presentQuoteFx(money: PresentmentMoney | null | undefined, now: Date = new Date()) {
  if (!money || money.currencyCode === money.shopCurrencyCode) return null;
  return {
    shopCurrencyCode: money.shopCurrencyCode,
    rate: money.rate,
    source: money.fxSource,
    asOf: money.fxAsOf === null ? null : new Date(money.fxAsOf * 1_000).toISOString(),
    lockedUntil: new Date(now.getTime() + money.lockMinutes * 60_000).toISOString(),
  };
}
