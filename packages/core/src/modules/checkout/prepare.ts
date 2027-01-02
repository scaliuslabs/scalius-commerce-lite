import { buyerLineTitle, newOrderLineId, orderLineBuyerText } from "../order-kernel";
import { orderBuyerRead } from "../products";
import { checkoutFileAttributeKeys, validateCheckoutAttributes } from "./attributes";
// src/modules/checkout/prepare.ts
// Storefront order creation — validates and prepares orders for the commit.

import { defaultOrderSalesChannelId } from "@scalius/shared/sales-channels";
import type { Database } from "@scalius/database/client";
import { assertOrderContact, resolveCheckoutContact, type CheckoutContactFieldSettings } from "./contact-fields";
import { DEFAULT_CURRENCY } from "@scalius/shared/currency";
import { defaultPriceIncrementMinor, type PricingCurrency } from "@scalius/shared/currency-policy";
import { fromMinor } from "@scalius/shared/money";
import {
    isForeignPresentment,
    presentmentFx,
    type PresentmentMoney,
} from "@scalius/shared/presentment";
import {
  buildStorefrontTaxAllocationLineId,
  readStorefrontTaxAuthority,
  type StorefrontTaxAuthoritySnapshot,
  type TaxQuote,
} from "../tax";
import {
    GIFT_CARD_PAYMENT_METHOD,
    GIFT_CARD_UNUSABLE_CODE,
    GIFT_CARD_UNUSABLE_MESSAGE,
    GiftCardChangedError,
    quoteGiftCardTender,
} from "../gift-cards";
import { isGiftCardTenderBlocked } from "@scalius/shared/gift-card-tender";
import { NO_PAYMENT_METHOD } from "@scalius/shared/order-payment-methods";
import { isPaymentTermsDays } from "@scalius/shared/payment-terms";
import { PAYMENT_TERMS_UNAVAILABLE_MESSAGE } from "./payment-terms";
import { BUILT_IN_PAYMENT_PROVIDERS, CASH_ON_DELIVERY_AMOUNT_REASON, gatewayAmountLimits, type PaymentProviders } from "../payments";
import { assertDiscountCodesApplied } from "../promotions";
import { checkoutLineInputs, checkoutPurchaseOptions, PAYMENT_METHOD_UNAVAILABLE_REASON, type CheckoutAppFunctions } from "./app-functions";
import { undecidedLineIssues } from "./line-decisions";
import { createAppLinePricer } from "./app-line-prices";
import { bundleLineProperties, createCartTransformer, orderLineBundles, presentTransformedCart, ruleErrorsOnBuyerLines } from "./cart-transform";
import { assertNoCheckoutRuleErrors, priceStorefrontCheckoutForMethod } from "./pricing";
import type { AppProviders } from "../../integrations/provider-port";
import type { CheckoutFence } from "./authority";
import {
    PaymentMethod,
    PaymentStatus,
    OrderStatus,
    FulfillmentStatus,
} from "@scalius/database/schema";
import { nanoid } from "nanoid";

import { generateOrderId } from "@scalius/shared/order-utils";
import { DELIVERY_HIERARCHY_COUNTRY, isMarketSubfolder } from "@scalius/shared/markets";
import { resolveAddressWithLocation, type ResolvedAddress } from "../customers";
import { checkoutDocument } from "../settings";
import { assertTermsAccepted } from "./terms-acceptance";
import { orderDue, orderPaymentFlow, payableDue, pricedPaymentMethod } from "./order-payment";
import { checkoutKeepsMethod } from "./kept-method";
import { ValidationError } from "@scalius/core/errors";
import {
  orderBillingAddressColumns,
  orderShippingAddressColumns,
  resolveCheckoutBillingAddress,
  type CreateStorefrontOrderCustomerIdentity,
  type CreateStorefrontOrderIdentity,
  type CreateStorefrontOrderInput,
  type CreateStorefrontOrderResult,
  MAX_ORDER_LINE_ITEMS,
  type StorefrontGiftCardIssue,
  type StorefrontGiftCardTenderSummary,
  type StorefrontOrderShippingMethodSnapshot,
} from "../orders";
import {
    isTrustedStorefrontCartValidationResult,
    paymentCountryIsStore,
    paymentCountryOf,
    summarizeStorefrontCartFulfilment,
    validateStorefrontCartItems,
    type StorefrontCartFulfilmentLine,
    type StorefrontCartValidatedItem,
    type StorefrontCartFulfilmentSummary,
    type StorefrontCartItemIssue,
    type StorefrontCartValidationResult,
    type StorefrontCartShippingLine,
    deliveryShippingLines,
} from "./cart-validation";
import { lineIdentityProperties, linePropertiesHash, linePurchaseOptionProperty, serializeOrderLineProperties } from "@scalius/shared/line-properties";
import { paymentMethodFits, type FulfillmentType } from "@scalius/shared/fulfilment";
import { hasFulfiller } from "../fulfilment";
import {
  type ActiveDeliveryLocationRow,
  type CalculatedRateOptions,
  resolveCalculatedDeliveryRates,
  type DeliveryRateKind,
  type DeliveryRateRow,
  DELIVERY_RATE_UNAVAILABLE_REASON,
  deliveryRateInCurrency,
  normalizeDeliveryDestination,
  normalizePostalPrefix,
  parseDeliveryRegionRows,
  resolveActiveDeliveryLocationNamesFromRows,
  resolveDeliveryRate,
  resolveDestinationZoneId,
  selectActiveDeliveryLocationRowsByIds,
  selectDeliveryRateRowsByIds,
  deliveryOptionBaseLines,
  orderDeliveryPromise,
  withExpectedDelivery,
  priceDeliveryOption,
} from "../delivery";

export interface StorefrontDeliveryPreflightInput {
    /** The address's country (absent: Bangladesh); a `delivery` rate must be one of its zone's. */
    shippingCountryCode?: string | null;
    /** Bangladesh's City/Thana/Area, needed only for a `delivery` rate there; pickup and no-method carts omit them. */
    city?: string | null;
    zone?: string | null;
    area?: string | null;
    /** Another country's admin area and postal code: shipping zones match on them. */
    shippingAdminArea?: string | null;
    shippingPostalCode?: string | null;
    shippingMethodId?: string | null;
    shippingRateToken?: string | null;
    cod?: boolean;
}

/** `details.reason` when a delivery rate is chosen but the address is missing. */
export const DELIVERY_ADDRESS_REQUIRED_REASON = "delivery_address_required";

export interface StorefrontDeliveryPreflightResult {
    /**
     * "delivery" ships to the address; "pickup" is collected at the store (no
     * address); null when the cart has nothing physical (no method, no fee).
     */
    kind: DeliveryRateKind | null;
    shippingMinor: number;
    rateToken?: string;
    rateCod?: boolean;
    /** The courier rate chosen, as the order keeps it (`orders.shipping_rate`). */
    shippingRate?: string;
    rateRows?: DeliveryRateRow[];
    /**
     * The options the preflight read with the chosen one (its zone's and
     * pickup), in the shop currency: pricing lists their per-cart charges from
     * them without another read when shipping profiles apply.
     */
    offeredRows?: DeliveryRateRow[];
    /** What each shipping profile pays of `shippingMinor` (a free shipping discount may exclude profiles). */
    shippingShares?: Array<{ profileId: string; amountMinor: number }>;
    shippingMethod: StorefrontOrderShippingMethodSnapshot | null;
    cityName: string | null;
    zoneName: string | null;
    areaName: string | null;
    /**
     * The destination the rate was priced for; set only for a `delivery`
     * rate. Bangladesh has its City/Thana/Area ids; another country its
     * admin area code and postal code (letters and digits) when given.
     */
    address: StorefrontDeliveryDestination | null;
    /** Where and when to collect; set only for a `pickup` rate. */
    pickup: { address: string | null; hours: string | null } | null;
    /** Every line's fulfilment type and the order-level consequences. */
    fulfilment: StorefrontCartFulfilmentSummary;
}

export interface StorefrontDeliveryDestination {
    countryCode: string;
    city: string | null;
    zone: string | null;
    area: string | null;
    adminArea: string | null;
    postalCode: string | null;
}

export interface StorefrontCheckoutPolicySnapshot {
    partialPaymentEnabled: boolean;
    partialPaymentAmount?: number;
    /**
     * The countries the active markets sell to (the authority read); a shipped
     * order must go to one, and an order with nothing to ship is placed in one.
     */
    shippingCountries?: readonly string[];
    /** Customer accounts contact fields from the checkout authority read. */
    contactFields?: CheckoutContactFieldSettings;
    /** Settings → Checkout: every order asks for a full billing address (off: Shopify's default). */
    requireFullBillingAddress?: boolean;
    /** Settings → Checkout: no order without the buyer's agreement to the terms (terms-acceptance.ts). */
    requireTermsAcceptance?: boolean;
    /** The authority snapshot's fence (`authority.ts`): the commit refuses when it moved. */
    authorityFence?: CheckoutFence;
    orderCreatedNotificationEnabled?: boolean;
    metaPurchaseEnabled?: boolean;
    /**
     * The terms (days) of a deferred method the API found this buyer
     * eligible for (payment-terms.ts); a deferred order without them is
     * refused, so no caller can skip the eligibility check.
     */
    paymentTermsDays?: number | null;
}

const STOREFRONT_DELIVERY_PREFLIGHT_RESULT_PROOF = Symbol("scalius.storefrontDeliveryPreflightResult");
const STOREFRONT_CHECKOUT_POLICY_SNAPSHOT_PROOF = Symbol("scalius.storefrontCheckoutPolicySnapshot");

function markTrustedStorefrontDeliveryPreflightResult(
    result: StorefrontDeliveryPreflightResult,
): StorefrontDeliveryPreflightResult {
    Object.defineProperty(result, STOREFRONT_DELIVERY_PREFLIGHT_RESULT_PROOF, {
        value: true,
        enumerable: false,
    });
    return result;
}

export function isTrustedStorefrontDeliveryPreflightResult(
    result: StorefrontDeliveryPreflightResult | undefined,
): result is StorefrontDeliveryPreflightResult {
    return Boolean(result && Reflect.get(result, STOREFRONT_DELIVERY_PREFLIGHT_RESULT_PROOF) === true);
}

export function createTrustedStorefrontCheckoutPolicySnapshot(
    snapshot: StorefrontCheckoutPolicySnapshot,
): StorefrontCheckoutPolicySnapshot {
    const trustedSnapshot = { ...snapshot };
    Object.defineProperty(trustedSnapshot, STOREFRONT_CHECKOUT_POLICY_SNAPSHOT_PROOF, {
        value: true,
        enumerable: false,
    });
    return trustedSnapshot;
}

export function isTrustedStorefrontCheckoutPolicySnapshot(
    snapshot: StorefrontCheckoutPolicySnapshot | undefined,
): snapshot is StorefrontCheckoutPolicySnapshot {
    return Boolean(snapshot && Reflect.get(snapshot, STOREFRONT_CHECKOUT_POLICY_SNAPSHOT_PROOF) === true);
}

type DeliveryPreflightLine = StorefrontCartShippingLine;

/** Each share's charge: nothing when its free-over amount (or a free profile) waived it. */
export function shareCharges(shares: ReadonlyArray<{ profileId: string; baseMinor: number; waived: boolean }>): Array<{ profileId: string; amountMinor: number }> {
    return shares.map((share) => ({ profileId: share.profileId, amountMinor: share.waived ? 0 : share.baseMinor }));
}

type DeliveryPreflightCart = {
    items: readonly DeliveryPreflightLine[];
    /** The cart's currency: a rate's fee and free-over amount convert into it (MARKETS-DESIGN step 6). */
    money?: PresentmentMoney;
};



/**
 * The delivery facts of a cart (Wave A §2.7). A cart with a physical line
 * needs exactly one method: a `delivery` rate needs the address, a `pickup`
 * rate needs none. A cart with nothing physical has no method, no fee and no
 * address, whatever the buyer sent.
 */
export function resolveStorefrontDeliveryPreflightFromRows(
    data: StorefrontDeliveryPreflightInput,
    cartValidation: DeliveryPreflightCart,
    locationRows: readonly ActiveDeliveryLocationRow[],
    shippingMethodRows: readonly DeliveryRateRow[],
): StorefrontDeliveryPreflightResult {
    if (!summarizeStorefrontCartFulfilment(cartValidation, null).requiresDeliveryMethod) {
        return markTrustedStorefrontDeliveryPreflightResult({
            kind: null,
            shippingMinor: 0,
            shippingMethod: null,
            cityName: null,
            zoneName: null,
            areaName: null,
            address: null,
            pickup: null,
            fulfilment: summarizeStorefrontCartFulfilment(cartValidation, null),
        });
    }

    const storedRateRow = data.shippingMethodId
        ? shippingMethodRows.find((row) => row.id === data.shippingMethodId)
        : undefined;
    const rateRow = storedRateRow ? deliveryRateInCurrency(storedRateRow, cartValidation.money) : undefined;
    if ((rateRow?.kind ?? "delivery") === "pickup") {
        const rate = resolveDeliveryRate({
            rate: rateRow,
            addressZoneId: null,
            lines: deliveryShippingLines(cartValidation.items),
            offered: shippingMethodRows.map((row) => deliveryRateInCurrency(row, cartValidation.money)),
        });
        return markTrustedStorefrontDeliveryPreflightResult({
            kind: "pickup",
            offeredRows: [...shippingMethodRows],
            shippingShares: shareCharges(rate.shares),
            shippingMinor: rate.feeMinor,
            shippingMethod: {
                id: rate.id,
                name: rate.name,
                description: rate.description,
                deliveryDays: null,
                baseAmountMinor: rate.baseFeeMinor,
                feeWaived: rate.freeOverApplied,
            },
            cityName: null,
            zoneName: null,
            areaName: null,
            address: null,
            pickup: {
                address: rateRow?.pickupAddress?.trim() || null,
                hours: rateRow?.pickupHours?.trim() || null,
            },
            fulfilment: summarizeStorefrontCartFulfilment(cartValidation, "pickup"),
        });
    }

    // A delivery rate must be a rate of the destination's zone: the most
    // specific match of its Bangladesh location, postal code, admin area and
    // country (MARKETS-DESIGN step 3b). No zone: no delivery rate.
    const destination = normalizeDeliveryDestination({
        countryCode: data.shippingCountryCode,
        city: data.city,
        zone: data.zone,
        area: data.area,
        adminArea: data.shippingAdminArea,
        postalCode: data.shippingPostalCode,
    });
    let locationNames: { cityName: string | null; zoneName: string | null; areaName: string | null } = {
        cityName: null,
        zoneName: null,
        areaName: null,
    };
    if (destination.countryCode === DELIVERY_HIERARCHY_COUNTRY) {
        if (!destination.city || !destination.zone) {
            // A chosen option the store no longer has was a pickup point (no address came with it): it is
            // gone, which the checkout repairs by itself. Asking for an address would blame the buyer.
            if (data.shippingMethodId && !storedRateRow) {
                resolveDeliveryRate({ rate: undefined, addressZoneId: null, lines: [] });
            }
            throw new ValidationError(
                "Enter the delivery address, city and thana, or choose pickup.",
                { reason: DELIVERY_ADDRESS_REQUIRED_REASON },
            );
        }
        locationNames = resolveActiveDeliveryLocationNamesFromRows(
            { city: destination.city, zone: destination.zone, area: destination.area },
            [...locationRows],
        );
    }
    const address: StorefrontDeliveryDestination = {
        countryCode: destination.countryCode,
        city: destination.city ?? null,
        zone: destination.zone ?? null,
        area: destination.area ?? null,
        adminArea: destination.adminArea ?? null,
        postalCode: destination.postalCode ?? null,
    };
    const rate = resolveDeliveryRate({
        rate: rateRow,
        addressZoneId: resolveDestinationZoneId(destination, {
            locations: locationRows,
            regions: parseDeliveryRegionRows(rateRow?.destinationRegions),
        }),
        lines: deliveryShippingLines(cartValidation.items),
        offered: shippingMethodRows.map((row) => deliveryRateInCurrency(row, cartValidation.money)),
    });

    return markTrustedStorefrontDeliveryPreflightResult({
        kind: rate.kind,
        offeredRows: [...shippingMethodRows],
        shippingShares: shareCharges(rate.shares),
        shippingMinor: rate.feeMinor,
        shippingMethod: {
            id: rate.id,
            name: rate.name,
            description: rate.description,
            deliveryDays: rate.deliveryDays,
            baseAmountMinor: rate.baseFeeMinor,
            feeWaived: rate.freeOverApplied,
        },
        cityName: locationNames.cityName,
        zoneName: locationNames.zoneName,
        areaName: locationNames.areaName,
        address,
        pickup: null,
        fulfilment: summarizeStorefrontCartFulfilment(cartValidation, "delivery"),
    });
}

/** Carrier results enter the same zone and fee resolver as flat delivery rates. */
export async function resolveStorefrontDeliveryPreflightWithRates(
    storefrontDb: Database,
    data: StorefrontDeliveryPreflightInput,
    cart: DeliveryPreflightCart,
    locations: readonly ActiveDeliveryLocationRow[],
    rows: readonly DeliveryRateRow[],
    options?: CalculatedRateOptions,
): Promise<StorefrontDeliveryPreflightResult> {
    if (!summarizeStorefrontCartFulfilment(cart, null).requiresDeliveryMethod || rows.find((row) => row.id === data.shippingMethodId)?.kind === "pickup" || !rows.some((row) => row.rateSource && row.rateSource !== "flat") || !cart.money) {
        return resolveStorefrontDeliveryPreflightFromRows(data, cart, locations, rows);
    }
    const destination = normalizeDeliveryDestination({ countryCode: data.shippingCountryCode, city: data.city, zone: data.zone, area: data.area, adminArea: data.shippingAdminArea, postalCode: data.shippingPostalCode });
    const zoneId = resolveDestinationZoneId(destination, { locations, regions: parseDeliveryRegionRows(rows[0]?.destinationRegions) });
    // A carrier quotes the parcel its option's own fee prices: the lines of the
    // profiles without their own rates behind it, never a free profile's.
    // An unweighed line weighs its profile's default weight, so one missing
    // weight never leaves the parcel without one.
    const shippedItems = cart.items.filter((item) => item.fulfillmentKind === "physical" && !item.isGiftCard);
    const shippingLines = deliveryShippingLines(shippedItems);
    const parcelFor = (row: DeliveryRateRow) => {
        const base = deliveryOptionBaseLines(row, shippingLines);
        const items = base.map((line) => shippedItems[shippingLines.indexOf(line)]!);
        return {
            lines: items.map((item) => ({ variantId: item.variantId ?? "", quantity: item.quantity ?? 1, unitPriceMinor: item.unitPriceMinor ?? 0, weightGrams: item.weightGrams ?? null })),
            weightGrams: base.reduce((sum, line) => sum + line.weightGrams * line.quantity, 0),
        };
    };
    const rateRows = await resolveCalculatedDeliveryRates({
        parcelFor,
        db: storefrontDb,
        rows: rows.filter((row) => row.kind === "pickup" || row.zoneId === zoneId),
        locationRows: locations,
        money: cart.money,
        request: {
            destination: { country: destination.countryCode, adminArea: destination.adminArea ?? null, city: locations.find((row) => row.id === destination.city)?.name ?? null, postalCode: destination.postalCode ?? null,
                placeIds: { city: destination.city ?? null, zone: destination.zone ?? null, area: destination.area ?? null } },
            origin: null,
            parcel: { lines: [], weightGrams: 0 },
            currency: cart.money.currencyCode, decimalPlaces: cart.money.decimalPlaces, cod: data.cod === true,
        },
        token: data.shippingRateToken,
        methodId: data.shippingMethodId,
        options,
    });
    if (data.shippingMethodId && !rateRows.some((row) => row.id === data.shippingMethodId)) {
        throw new ValidationError("This delivery option is unavailable. Choose another delivery option.", {
            reason: DELIVERY_RATE_UNAVAILABLE_REASON,
            shippingRates: rateRows.flatMap((stored) => {
                const charge = priceDeliveryOption(deliveryRateInCurrency(stored, cart.money), shippingLines);
                return charge
                    ? [{ id: stored.id, name: stored.name, kind: stored.kind ?? "delivery", amount: fromMinor(charge.chargeMinor, cart.money!.decimalPlaces), amountMinor: charge.chargeMinor }]
                    : [];
            }),
        });
    }
    const result = resolveStorefrontDeliveryPreflightFromRows(data, cart, locations, rateRows);
    result.rateRows = rateRows;
    const selected = rateRows.find((row) => row.id === data.shippingMethodId);
    result.rateToken = selected?.rateToken;
    result.rateCod = selected?.rateCod;
    if (selected?.rateSource && selected.rateChosen) result.shippingRate = JSON.stringify({ courier: selected.rateSource, service: selected.rateChosen });
    return result;
}

export async function validateStorefrontDeliveryPreflight(
    storefrontDb: Database,
    data: StorefrontDeliveryPreflightInput,
    cartValidation: DeliveryPreflightCart,
    options?: CalculatedRateOptions,
): Promise<StorefrontDeliveryPreflightResult> {
    if (!summarizeStorefrontCartFulfilment(cartValidation, null).requiresDeliveryMethod) {
        return resolveStorefrontDeliveryPreflightFromRows(data, cartValidation, [], []);
    }
    const destination = normalizeDeliveryDestination({
        countryCode: data.shippingCountryCode,
        city: data.city,
        zone: data.zone,
        area: data.area,
        adminArea: data.shippingAdminArea,
        postalCode: data.shippingPostalCode,
    });
    const readBatch = [
        selectActiveDeliveryLocationRowsByIds(storefrontDb, [destination.city, destination.zone, destination.area]
            .filter((id): id is string => typeof id === "string" && id.trim().length > 0)),
        // The rate row carries the zone regions that can match the destination (same statement).
        selectDeliveryRateRowsByIds(
            storefrontDb,
            data.shippingMethodId ? [data.shippingMethodId] : [],
            [destination],
        ),
    ];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Drizzle D1 batch typing limitation
    const [locationRows, shippingMethodRows] = await storefrontDb.batch(readBatch as any);

    return resolveStorefrontDeliveryPreflightWithRates(
        storefrontDb,
        data,
        cartValidation,
        Array.isArray(locationRows) ? locationRows as ActiveDeliveryLocationRow[] : [],
        Array.isArray(shippingMethodRows) ? shippingMethodRows as DeliveryRateRow[] : [],
        options,
    );
}

/**
 * Every line of a prepared order has a type with a registered fulfiller
 * (F13). Types come from the delivery preflight, so physical lines are
 * already `ship` or `pickup` here.
 */
export function assertStorefrontLineFulfilment(
    cartValidation: Pick<StorefrontCartValidationResult, "items">,
    delivery: Pick<StorefrontDeliveryPreflightResult, "fulfilment">,
): FulfillmentType[] {
    const issues: StorefrontCartItemIssue[] = [];
    const types = cartValidation.items.map((item, position): FulfillmentType => {
        const type = delivery.fulfilment.lineTypes[position] ?? null;
        if (type === null || !hasFulfiller(type)) {
            issues.push({
                index: item.index,
                cartKey: item.cartKey ?? null,
                productId: item.productId,
                variantId: item.variantId,
                code: "fulfilment_unavailable",
                action: "remove",
                message: `${item.productName}${item.variantLabel ? ` (${item.variantLabel})` : ""} can't be ordered online right now.`,
                productName: item.productName,
                variantLabel: item.variantLabel,
                requestedQuantity: item.quantity,
            });
            return "ship";
        }
        return type;
    });
    if (issues.length > 0) {
        throw new ValidationError("Some items in your cart need attention.", { itemIssues: issues });
    }
    return types;
}

/** `details.reason` when no active market sells to the shipping country. */
export const SHIPPING_COUNTRY_UNAVAILABLE_REASON = "shipping_country_unavailable";

/**
 * The shipped order's address snapshot (MARKETS-DESIGN D7): Bangladesh's
 * City/Thana/Area from the delivery preflight (which read and checked the
 * locations) fills the locality and thana, and the country's rules check the
 * rest. A buyer can never skip validation. `shippingCountries` (the authority
 * read) are the countries the active markets sell to; another is refused.
 */
export function resolveStorefrontShippingAddress(
    data: Pick<CreateStorefrontOrderInput,
        "shippingCountryCode" | "shippingAddress" | "shippingAddressLine2" | "shippingDependentLocality"
        | "shippingLocality" | "shippingAdminArea" | "shippingPostalCode">,
    delivery: Pick<StorefrontDeliveryPreflightResult, "address" | "cityName" | "zoneName" | "areaName">,
    shippingCountries?: readonly string[],
): ResolvedAddress {
    const destination = delivery.address;
    if (!destination) {
        throw new ValidationError(
            "Enter the delivery address, city and thana, or choose pickup.",
            { reason: DELIVERY_ADDRESS_REQUIRED_REASON },
        );
    }
    if (shippingCountries && !shippingCountries.includes(destination.countryCode)) {
        throw new ValidationError("We don't ship to this country.", {
            reason: SHIPPING_COUNTRY_UNAVAILABLE_REASON,
            countryCode: destination.countryCode,
        });
    }
    // The admin area and postal code are the ones the rate was priced for.
    if (
        destination.countryCode !== DELIVERY_HIERARCHY_COUNTRY
        && (normalizePostalPrefix(data.shippingPostalCode) || null) !== destination.postalCode
    ) {
        throw new ValidationError("The postal code changed since delivery was priced. Review the delivery options.", {
            reason: DELIVERY_RATE_UNAVAILABLE_REASON,
        });
    }
    return resolveAddressWithLocation(
        {
            countryCode: destination.countryCode,
            line1: data.shippingAddress,
            line2: data.shippingAddressLine2,
            dependentLocality: data.shippingDependentLocality,
            locality: data.shippingLocality,
            adminArea: destination.countryCode === DELIVERY_HIERARCHY_COUNTRY ? data.shippingAdminArea : destination.adminArea,
            postalCode: data.shippingPostalCode,
        },
        {
            location: destination.city && destination.zone
                ? {
                    city: destination.city,
                    zone: destination.zone,
                    area: destination.area,
                    cityName: delivery.cityName,
                    zoneName: delivery.zoneName,
                    areaName: delivery.areaName,
                }
                : null,
            problems: [],
        },
    );
}

/** Refusal when a gift card leaves less than the gateway's minimum charge (§4.3). */
export const GIFT_CARD_REMAINDER_TOO_SMALL_MESSAGE =
    "The amount left is too small to pay by card; pay it cash on delivery or use less gift card balance.";

const GIFT_CARD_DUPLICATE_MESSAGE = "This gift card is already applied.";
const GIFT_CARD_NOT_NEEDED_MESSAGE = "Your order is already covered, so this gift card wasn't used.";
const GIFT_CARD_NOT_ELIGIBLE_MESSAGE = "Gift cards can't pay for gift cards, so this one wasn't used.";

/**
 * Gift cards as a tender on a priced order (Wave B §4.3), shared by the tax
 * quote and checkout so the amount a buyer reviews is the amount the order
 * debits. A gift card never pays for gift-card lines; tender never changes
 * taxes or discounts. No handles: no read, amount due = total.
 */
export async function quoteStorefrontGiftCardTender(
    db: Database,
    input: {
        handles: readonly string[];
        masterSecret: string | null;
        taxQuote: Pick<TaxQuote, "totalMinor" | "lines">;
        /** Tax allocation line ids of the gift-card lines. */
        giftCardLineIds: ReadonlySet<string>;
        /** The order's currency and rate: a card in any currency of the store pays at the store's rates (MARKETS-DESIGN step 6). */
        money: PresentmentMoney;
    },
): Promise<StorefrontGiftCardTenderSummary> {
    const giftCardLineTotalMinor = input.taxQuote.lines
        .filter((line) => input.giftCardLineIds.has(line.lineId))
        .reduce((total, line) => total + line.totalMinor, 0);
    const handles = [...input.handles];
    const none: StorefrontGiftCardTenderSummary = {
        handles,
        giftCardLineTotalMinor,
        applied: [],
        appliedTotalMinor: 0,
        amountDueMinor: input.taxQuote.totalMinor,
        unusableHandles: [],
        issues: [],
    };
    if (handles.length === 0) return none;

    const quote = await quoteGiftCardTender(db, {
        handles,
        masterSecret: input.masterSecret,
        money: input.money,
        totalMinor: input.taxQuote.totalMinor,
        giftCardLineTotalMinor,
        // A deposit plan is never made for an order with gift cards: the
        // remainder is charged in full (plan-less balance) or collected as cash.
        depositPlan: false,
    });
    const unusable = new Set(quote.unusableHandles);
    const issues: StorefrontGiftCardIssue[] = quote.unusableHandles.map((handle) => ({
        handle,
        code: GIFT_CARD_UNUSABLE_CODE,
        message: GIFT_CARD_UNUSABLE_MESSAGE,
    }));
    const resolvedHandles = new Set(quote.cards.map((card) => card.handle));
    for (const handle of handles) {
        // Another handle already named the same card (the resolver kept the first).
        if (!unusable.has(handle) && !resolvedHandles.has(handle)) {
            issues.push({ handle, code: "gift_card_duplicate", message: GIFT_CARD_DUPLICATE_MESSAGE });
        }
    }
    if (isGiftCardTenderBlocked(quote.tender)) {
        return { ...none, unusableHandles: quote.unusableHandles, issues };
    }
    const cardById = new Map(quote.cards.map((card) => [card.giftCardId, card]));
    for (const issue of quote.tender.issues) {
        if (issue.code === "card_not_applied") {
            // What is left is gift-card lines (anti-laundering), or nothing at all.
            const giftCardLinesLeft = giftCardLineTotalMinor > 0;
            issues.push({
                handle: cardById.get(issue.id)?.handle ?? null,
                code: giftCardLinesLeft ? "gift_card_not_eligible" : "gift_card_not_needed",
                message: giftCardLinesLeft ? GIFT_CARD_NOT_ELIGIBLE_MESSAGE : GIFT_CARD_NOT_NEEDED_MESSAGE,
            });
        }
    }
    return {
        handles,
        giftCardLineTotalMinor,
        applied: quote.tender.applied.map((application) => {
            const card = cardById.get(application.id)!;
            return {
                giftCardId: application.id,
                handle: card.handle,
                last4: card.last4,
                appliedMinor: application.appliedMinor,
                balanceMinor: card.balanceMinor,
                // Recorded as the tender's settlement.
                ...(card.debit ? { card: card.debit(application.appliedMinor) } : {}),
            };
        }),
        appliedTotalMinor: quote.tender.appliedTotalMinor,
        amountDueMinor: quote.tender.amountDueMinor,
        unusableHandles: quote.unusableHandles,
        issues,
    };
}

/**
 * The order the buyer reviewed is the order placed (checked after the quote
 * fingerprint): every card still usable and the amount due unchanged, or
 * `GiftCardChangedError` (409 `gift_card_changed`) before anything is
 * written. Requests without gift cards pass untouched.
 */
export function assertStorefrontGiftCardTenderReviewed(
    tender: Pick<StorefrontGiftCardTenderSummary, "handles" | "unusableHandles" | "amountDueMinor">,
    expectedAmountDueMinor: number | null | undefined,
): void {
    const expected = expectedAmountDueMinor ?? undefined;
    if (tender.handles.length === 0 && expected === undefined) return;
    if (tender.unusableHandles.length > 0 || expected !== tender.amountDueMinor) {
        throw new GiftCardChangedError();
    }
}

/**
 * Validates and prepares a storefront order for synchronous checkout commit.
 * Performs server-side price verification, discount validation, shipping verification,
 * and partial payment checks. Returns the committed order identity plus the prepared commit payload.
 *
 * @param storefrontDb - The D1 database instance (from c.get("db"))
 * @param data - Parsed and validated order input
 * @param requestUrl - The original request URL
 */
export async function createStorefrontOrder(
    storefrontDb: Database,
    data: CreateStorefrontOrderInput,
    requestUrl: string,
    identity?: CreateStorefrontOrderIdentity,
    prevalidatedCart?: StorefrontCartValidationResult,
    prevalidatedDelivery?: StorefrontDeliveryPreflightResult,
    customerIdentity?: CreateStorefrontOrderCustomerIdentity,
    /** The store currency at its price increment (direct callers: the default store's). */
    requestCurrency: PricingCurrency = {
        code: DEFAULT_CURRENCY.code,
        decimalPlaces: DEFAULT_CURRENCY.decimalPlaces,
        priceIncrementMinor: defaultPriceIncrementMinor(DEFAULT_CURRENCY.code),
    },
    checkoutPolicySnapshot?: StorefrontCheckoutPolicySnapshot,
    taxAuthoritySnapshot?: StorefrontTaxAuthoritySnapshot,
    /** SCALIUS_SECRET, which opens gift-card apply handles (null: every handle is unusable). */
    giftCardAuthority: { masterSecret?: string | null } = {},
    /**
     * The apps' checkout functions (none: platform pricing only), the order
     * channel they see, and the request's payment gateways (built-in only
     * when absent).
     */
    appOptions: {
        apps?: CheckoutAppFunctions;
        channel?: "online_store" | "agent";
        paymentProviders?: PaymentProviders;
        /** The store's enabled methods, as the quote read them (`payableDue`). */
        enabledMethods?: readonly string[];
        /** The request's app providers (an app tax provider). */
        appProviders?: AppProviders;
    } = {},
): Promise<CreateStorefrontOrderResult> {
    if (data.items.length > MAX_ORDER_LINE_ITEMS) {
        throw new ValidationError(
            `Checkout supports at most ${MAX_ORDER_LINE_ITEMS} line items.`,
        );
    }

    // Customer accounts decides which contacts checkout keeps; whether this
    // order needs a phone is decided once its lines and payment are known.
    const contact = resolveCheckoutContact(checkoutPolicySnapshot?.contactFields, data);

    if (prevalidatedCart && !isTrustedStorefrontCartValidationResult(prevalidatedCart)) {
        throw new ValidationError("Checkout cart validation could not be trusted. Please retry checkout.");
    }

    const attributes = validateCheckoutAttributes(appOptions?.apps, data.attributes, true);
    const appContext = {
        attributes,
        channel: appOptions.channel ?? "online_store",
        customerId: customerIdentity?.customerId ?? null,
        destination: data.shippingCountryCode ? { country: data.shippingCountryCode, city: null, zone: null } : null,
        discountCodes: data.discountCodes,
    } as const;
    const validated = prevalidatedCart ?? await validateStorefrontCartItems(
        storefrontDb,
        data.items.map((item) => ({
            cartKey: item.cartKey,
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
            price: item.price,
            productName: item.productName,
            variantLabel: item.variantLabel,
            properties: item.properties,
            ...(item.purchaseOptions?.length ? { purchaseOptions: item.purchaseOptions } : {}),
        })),
        {
            inventoryPool: data.inventoryPool,
            market: { placing: true, shippingMethodId: data.shippingMethodId, shippingCountryCode: data.shippingCountryCode, billingCountryCode: data.billingCountryCode, customerId: customerIdentity?.customerId ?? null },
            currencyCode: requestCurrency.code,
            priceIncrementMinor: requestCurrency.priceIncrementMinor,
            // A line's purchase option must be one an active app offers.
            purchaseOptions: checkoutPurchaseOptions(appOptions.apps),
            lineInputs: checkoutLineInputs(appOptions.apps),
            // The order's sales channel: its publications and its locations' units.
            salesChannelId: defaultOrderSalesChannelId(appOptions.channel ?? "online_store"),
            // The apps' lines and line prices, as the quote saw them.
            linePricer: createAppLinePricer(storefrontDb, appOptions.apps, appContext),
            transformer: createCartTransformer(storefrontDb, appOptions.apps, appContext),
            buyerRead: orderBuyerRead(data.presence),
        },
    );

    // Apps that rewrote the lines (`cart.transform`): the buyer sees their own
    // lines, the order holds the rewritten ones.
    const transform = validated.transform;
    const buyerCart = transform ? presentTransformedCart(validated, transform, data.items) : validated;
    if (!validated.valid || !buyerCart.valid) {
        throw new ValidationError("Some items in your cart need attention.", { itemIssues: buyerCart.issues });
    }
    // A line an app needs a decision on (a protection plan or its decline) is never placed undecided.
    const undecided = undecidedLineIssues(validated.items, checkoutLineInputs(appOptions.apps));
    if (undecided.length > 0) {
        throw new ValidationError("Some items in your cart need a choice before checkout.", { itemIssues: undecided });
    }
    const cartValidation = validated;
    const orderLines: ReadonlyArray<{ cartKey?: string | null }> = transform ? transform.items : data.items;
    if (
        cartValidation.items.length !== orderLines.length ||
        orderLines.some((_, index) => !cartValidation.items.some((item) => item.index === index))
    ) {
        throw new ValidationError("Checkout cart validation returned an incomplete item set. Please retry checkout.");
    }

    // ------------------------------------------------------------------
    // 1. Batched Reads
    // ------------------------------------------------------------------
    if (prevalidatedDelivery && !isTrustedStorefrontDeliveryPreflightResult(prevalidatedDelivery)) {
        throw new ValidationError("Checkout delivery validation could not be trusted. Please retry checkout.");
    }

    const deliveryPreflight = prevalidatedDelivery ?? await validateStorefrontDeliveryPreflight(
        storefrontDb,
        {
            shippingCountryCode: data.shippingCountryCode,
            city: data.city,
            zone: data.zone,
            area: data.area,
            shippingAdminArea: data.shippingAdminArea,
            shippingPostalCode: data.shippingPostalCode,
            shippingMethodId: data.shippingMethodId,
        },
        cartValidation,
    );

    const lineTypes = assertStorefrontLineFulfilment(cartValidation, deliveryPreflight);
    const { requiresShipping, allowsCashOnDelivery } = deliveryPreflight.fulfilment;
    const giftCardHandles = (data.giftCards ?? []).map((card) => card.handle);
    // Where the order is handed over (paymentCountryOf): the delivery country,
    // else the store's own, which the tax authority carries. A direct caller
    // without one reads it now, and the order is priced with that read.
    const handedOverAtStore = paymentCountryIsStore(deliveryPreflight.fulfilment);
    const taxAuthority = taxAuthoritySnapshot
        ?? (handedOverAtStore ? await readStorefrontTaxAuthority(storefrontDb, [data.billingCountryCode]) : undefined);
    const paymentCountry = paymentCountryOf(
        deliveryPreflight.fulfilment,
        deliveryPreflight.address?.countryCode,
        taxAuthority?.originCountry,
    );
    const assertCashOnDeliveryFits = (paymentMethod: string) => {
        if (!paymentMethodFits((appOptions.paymentProviders ?? BUILT_IN_PAYMENT_PROVIDERS).paymentKind(paymentMethod), allowsCashOnDelivery)) {
            throw new ValidationError("Cash on delivery isn't available for this order. Choose an online payment method.");
        }
        // A method that doesn't serve the country the order is handed over in (cash on delivery: Bangladesh).
        const countryIssue = (appOptions.paymentProviders ?? BUILT_IN_PAYMENT_PROVIDERS)
            .countryIssue(paymentMethod, paymentCountry, handedOverAtStore ? "store" : "delivery");
        if (countryIssue) throw new ValidationError(countryIssue, { reason: PAYMENT_METHOD_UNAVAILABLE_REASON });
    };
    if (requiresShipping && !data.shippingAddress?.trim()) {
        throw new ValidationError(
            "Enter the delivery address, city and thana, or choose pickup.",
            { reason: DELIVERY_ADDRESS_REQUIRED_REASON },
        );
    }
    // The shipping-address snapshot, validated by its country's rules; the
    // country must be one an active market sells to (MARKETS-DESIGN step 3a).
    const shippingAddress = requiresShipping
        ? resolveStorefrontShippingAddress(data, deliveryPreflight, checkoutPolicySnapshot?.shippingCountries)
        : null;

    if (
        checkoutPolicySnapshot
        && !isTrustedStorefrontCheckoutPolicySnapshot(checkoutPolicySnapshot)
    ) {
        throw new ValidationError("Checkout policy validation could not be trusted. Please retry checkout.");
    }

    // Compatibility for direct Core callers. The API route supplies its
    // already-fresh policy snapshot and skips this extra database roundtrip.
    const fallbackSettings = checkoutPolicySnapshot
        ? null
        : await checkoutDocument.read(storefrontDb);

    // The store's terms: required only when the merchant says, then recorded with the order.
    const termsAccepted = assertTermsAccepted(
        checkoutPolicySnapshot?.requireTermsAcceptance ?? fallbackSettings?.requireTermsAcceptance ?? false,
        data.termsAccepted,
    );

    // The billing address (Shopify's rule): the shipping address bills an
    // order that ships unless the buyer sent another; an order that ships
    // nothing needs one (minimal unless the merchant requires a full one); a
    // pickup order needs one only when the merchant requires it. Its country
    // must be one an active market sells to.
    const billing = resolveCheckoutBillingAddress(data, {
        path: requiresShipping ? "delivery" : deliveryPreflight.kind === "pickup" ? "pickup" : "none",
        requireFullBillingAddress: checkoutPolicySnapshot?.requireFullBillingAddress
            ?? fallbackSettings?.requireFullBillingAddress
            ?? false,
        sellingCountries: checkoutPolicySnapshot?.shippingCountries,
    });

    const accountOwnerCustomer = customerIdentity ? { id: customerIdentity.customerId } : null;

    const validatedItemByIndex = new Map(cartValidation.items.map((item) => [item.index, item]));
    const paymentProviders = appOptions.paymentProviders ?? BUILT_IN_PAYMENT_PROVIDERS;
    // The order keeps an option's words only where the buyer read them: paying this way keeps their method for it.
    const readTexts = new Map(checkoutKeepsMethod({
        apps: appOptions.apps, items: cartValidation.items, customerId: accountOwnerCustomer?.id, channel: appOptions.channel,
        methods: data.paymentMethod ? [data.paymentMethod] : [], providers: paymentProviders,
    })?.options.map((option) => [option.id, option.description ?? undefined]));

    // Stable allocation identities are established before either promotion or
    // tax evaluation. Commit-time re-evaluation uses these same ids.
    const lineTypeByIndex = new Map(cartValidation.items.map((item, position) => [item.index, lineTypes[position]!]));
    // Each bundle line's membership; an expanded bundle's buyer inputs are frozen once, on its anchor (the line holding its add-ons).
    const lineBundles = orderLineBundles(cartValidation.items);
    const kitWords = new Map((cartValidation.transform?.expansions ?? []).flatMap(({ sourceIndex, words }) => words ? [[sourceIndex, words] as const] : []));
    const preparedItems = orderLines.map((item, idx) => {
        const validatedItem = validatedItemByIndex.get(idx)!;
        return {
            id: newOrderLineId(idx),
            taxAllocationLineId: buildStorefrontTaxAllocationLineId(idx, validatedItem.variantId),
            cartKey: validatedItem.cartKey ?? item.cartKey ?? null,
            productId: validatedItem.productId,
            variantId: validatedItem.variantId,
            quantity: validatedItem.quantity,
            unitPriceMinor: validatedItem.unitPriceMinor,
            baseUnitPriceMinor: validatedItem.baseUnitPriceMinor,
            isGiftCard: validatedItem.isGiftCard === true,
            // The order line keeps the apps' add-ons with its buyer inputs: unit = base + both.
            propertiesPriceMinor: validatedItem.propertiesPriceMinor + (validatedItem.adjustmentsMinor ?? 0),
            // Then its purchase options (one `_purchase_option` each), after the add-ons.
            properties: serializeOrderLineProperties([
                ...validatedItem.properties,
                ...(lineBundles.get(validatedItem.index)?.anchor ? validatedItem.bundle?.properties ?? [] : []),
                ...bundleLineProperties(lineBundles.get(validatedItem.index)),
                ...(validatedItem.adjustments ?? []),
                ...(validatedItem.purchaseOptions ?? []).map((option) => linePurchaseOptionProperty(option.id, option.title, readTexts.get(option.id))),
            ]),
            fulfillmentType: lineTypeByIndex.get(idx)!,
            productName: validatedItem.productName,
            variantLabel: validatedItem.variantLabel,
            buyerText: orderLineBuyerText(validatedItem, validatedItem.words, validatedItem.bundle?.kit ? {
                title: validatedItem.bundle.title,
                buyerTitle: kitWords.has(validatedItem.sourceIndex) ? buyerLineTitle(kitWords.get(validatedItem.sourceIndex)!) : null,
            } : null),
            inventoryTracked: validatedItem.inventoryTracked,
            taxClassId: validatedItem.taxClassId,
            productImageMediaId: validatedItem.productImageMediaId,
        };
    });

    // ------------------------------------------------------------------
    // PARTIAL PAYMENT SECURITY CHECK
    // ------------------------------------------------------------------
    // Only where the order's currency and country take the advance and its cash rest.
    const orderCurrencyCode = cartValidation.money?.currencyCode ?? requestCurrency.code;
    const flow = orderPaymentFlow({
        partialPaymentEnabled: checkoutPolicySnapshot?.partialPaymentEnabled ?? fallbackSettings?.partialPaymentEnabled ?? false,
        partialPaymentAmount: checkoutPolicySnapshot?.partialPaymentAmount ?? fallbackSettings?.partialPaymentAmount ?? 0,
    }, {
        currencyCode: orderCurrencyCode,
        shopCurrencyCode: cartValidation.money?.shopCurrencyCode ?? requestCurrency.code,
        paymentCountryCode: paymentCountry,
    });
    const isPartialEnabled = flow.partialPaymentEnabled;

    // ------------------------------------------------------------------
    // PRICE: promotions or bundles, then the apps' functions, then tax
    // (pricing.ts: the same rule as the tax quote the buyer reviewed).
    // Typed codes fail closed; an app rule the cart breaks blocks the order.
    // ------------------------------------------------------------------
    const { pricing, giftCardTender, appDepositMinor } = await priceStorefrontCheckoutForMethod(storefrontDb, {
        paymentMethod: pricedPaymentMethod(data.paymentMethod, { flow, currencyCode: orderCurrencyCode, cashFits: allowsCashOnDelivery }, paymentProviders),
        attributes,
        cartValidation,
        delivery: deliveryPreflight,
        discountCodes: data.discountCodes,
        customerId: accountOwnerCustomer?.id,
        // The contact the order keeps: cart.validate apps see the fields their scopes reveal (a fraud check).
        contact: {
            name: data.customerName?.trim() || null,
            email: contact.customerEmail,
            phone: data.customerPhone?.trim() || null,
            address: shippingAddress
                ? { line1: shippingAddress.line1 ?? null, line2: shippingAddress.line2 ?? null, dependentLocality: shippingAddress.dependentLocality ?? null }
                : null,
        },
        // Segment-limited promotions: the signed-in account only, as the commit re-check sees it.
        segmentCustomerId: accountOwnerCustomer?.id ?? null,
        // A tax-exempt account pays no tax (read with its session; a guest never is).
        taxExemption: customerIdentity?.taxExemption ?? null,
        currency: requestCurrency,
        taxAuthority,
        apps: appOptions.apps,
        appProviders: appOptions.appProviders,
        channel: appOptions.channel ?? "online_store",
        // An order that ships nothing is taxed at its billing address.
        billing: billing.address
            ? { countryCode: billing.address.countryCode, adminArea: billing.address.adminArea, postalCode: billing.address.postalCode }
            : null,
        location: {
            countryCode: deliveryPreflight.address?.countryCode ?? data.shippingCountryCode ?? null,
            city: data.city,
            zone: data.zone,
            area: data.area,
            adminArea: data.shippingAdminArea,
            postalCode: data.shippingPostalCode,
        },
    }, (quote) => quoteStorefrontGiftCardTender(storefrontDb, {
        // Gift cards as a tender (§4.3): the debit at commit is the hold.
        handles: giftCardHandles,
        masterSecret: giftCardAuthority.masterSecret ?? null,
        taxQuote: quote,
        money: cartValidation.money,
        giftCardLineIds: new Set(preparedItems
            .filter((item) => item.isGiftCard)
            .map((item) => item.taxAllocationLineId)),
    }));
    assertNoCheckoutRuleErrors(ruleErrorsOnBuyerLines(pricing.ruleErrors, cartValidation));
    assertDiscountCodesApplied(pricing.typedCodes);
    const bundleDiscountByLine = new Map(pricing.bundleLines.map((line) => [line.lineId, line.amountMinor]));
    const taxQuote = pricing.taxQuote;
    const shippingMethod = pricing.shippingMethod;

    const giftCardsApplied = giftCardTender.appliedTotalMinor > 0;
    const coveredByGiftCards = giftCardsApplied && giftCardTender.amountDueMinor === 0;
    // Fully covered: the order is paid by gift card whatever method was sent; one that costs nothing is
    // paid as it commits, with no method at all.
    const nothingToPay = taxQuote.totalMinor === 0;
    const paymentMethod = nothingToPay ? NO_PAYMENT_METHOD : coveredByGiftCards ? GIFT_CARD_PAYMENT_METHOD : data.paymentMethod;
    const settled = nothingToPay || coveredByGiftCards;
    if ((paymentMethod === GIFT_CARD_PAYMENT_METHOD || paymentMethod === NO_PAYMENT_METHOD) && !settled) {
        // The buyer saw the cards cover the order; they no longer do.
        if (giftCardHandles.length > 0) throw new GiftCardChangedError();
        throw new ValidationError("Choose how to pay for this order.", { reason: PAYMENT_METHOD_UNAVAILABLE_REASON });
    }
    if (!settled) assertCashOnDeliveryFits(paymentMethod);
    // A deferred method (an invoice) charges nothing now: the order commits
    // unpaid with its terms, takes no advance deposit, and is refused unless
    // the API found this buyer eligible (the snapshot carries the terms).
    const deferred = !settled && paymentProviders.isDeferred(paymentMethod);
    const paymentTermsDays = deferred ? checkoutPolicySnapshot?.paymentTermsDays ?? null : null;
    if (deferred && !isPaymentTermsDays(paymentTermsDays)) {
        throw new ValidationError(PAYMENT_TERMS_UNAVAILABLE_MESSAGE, { reason: PAYMENT_METHOD_UNAVAILABLE_REASON });
    }
    // The deposit plan's balance is cash on delivery: it applies only where
    // cash fits every line, so a download or a gift card is paid in full
    // online and delivered at once (`orderDue`).
    const depositApplies = isPartialEnabled && !deferred && allowsCashOnDelivery;
    if (paymentMethod === PaymentMethod.COD) {
        // Cash on delivery collects cash amounts (whole taka in BDT): an
        // amount due it cannot collect exactly is refused before the commit.
        const cashIssue = (appOptions.paymentProviders ?? BUILT_IN_PAYMENT_PROVIDERS)
            .amountIssue(paymentMethod, giftCardTender.amountDueMinor, taxQuote.currencyCode);
        if (cashIssue) throw new ValidationError(cashIssue, { reason: CASH_ON_DELIVERY_AMOUNT_REASON });
    }

    if (isPartialEnabled && paymentMethod === PaymentMethod.COD) {
        throw new ValidationError(giftCardsApplied
            ? "This store takes an advance payment online. Pay the rest online, or cover the whole order with gift cards."
            : "Advance deposit is required. COD cannot be selected for the full amount directly.");
    }
    // What the quote said, whatever the method: a deferred one charges none of it now.
    const due = payableDue(orderDue({
        flow,
        currencyCode: taxQuote.currencyCode,
        totalMinor: taxQuote.totalMinor,
        giftCardMinor: giftCardTender.appliedTotalMinor,
        // The advance's rest is cash.
        cashFits: allowsCashOnDelivery,
        appDepositMinor,
    }), appOptions.enabledMethods ?? [], {
        flow: { checkoutMode: null, ...flow },
        currencyCode: taxQuote.currencyCode,
        cashFits: allowsCashOnDelivery,
        paymentCountryCode: paymentCountry,
    }, paymentProviders);
    const requiresCashCollection = paymentMethod === PaymentMethod.COD || (due.onDeliveryMinor > 0 && !deferred);
    // An order that costs nothing keeps its free delivery whichever way it was quoted: no cash is collected.
    if (deliveryPreflight.rateToken && !nothingToPay && deliveryPreflight.rateCod !== requiresCashCollection) {
        throw new ValidationError("The payment choice changed the delivery requirements. Review delivery again.", {
            reason: DELIVERY_RATE_UNAVAILABLE_REASON,
            cod: requiresCashCollection,
        });
    }
    // The one contact rule (orderContactNeeds): a phone unless the merchant
    // opted in and the order is only digital or service lines, paid in full
    // online, outside Bangladesh; then email is required.
    assertOrderContact(checkoutPolicySnapshot?.contactFields, {
        customerPhone: data.customerPhone,
        customerEmail: contact.customerEmail,
        lines: cartValidation.items,
        paymentMethod,
        // The rest of an app's deposit is no cash at the door.
        depositPlan: depositApplies && !giftCardsApplied && !due.prepaid,
        deferred,
        // Where the order is placed: its shipping country, else its billing country.
        countryCode: deliveryPreflight.address?.countryCode ?? billing.address?.countryCode ?? null,
    });
    if (giftCardsApplied) {
        // A gateway charges the remainder: below its minimum it cannot.
        const gateway = (appOptions.paymentProviders ?? BUILT_IN_PAYMENT_PROVIDERS).get(paymentMethod);
        const limits = gateway ? gatewayAmountLimits(gateway, taxQuote.currencyCode) : null;
        if (limits && giftCardTender.amountDueMinor < limits.minMinor) {
            throw new ValidationError(GIFT_CARD_REMAINDER_TOO_SMALL_MESSAGE, { reason: "gift_card_remainder_too_small" });
        }
    }

    // ------------------------------------------------------------------
    // Build Commit Payload
    // ------------------------------------------------------------------
    const orderId = identity?.orderId ?? generateOrderId();
    // The rate this order keeps: its market's, locked for the market's minutes
    // from now; the quote and the order price at the same rate (the authority
    // fence refuses a commit after the rate changed).
    const orderFx = cartValidation.money && isForeignPresentment(cartValidation.money)
        ? (() => {
            const fx = presentmentFx(cartValidation.money);
            return {
                shopCurrency: fx.shopCurrency,
                fxRate: fx.fxRate,
                fxSource: fx.fxSource,
                fxAsOf: fx.fxAsOf === null ? null : Math.floor(fx.fxAsOf.getTime() / 1_000),
                fxLockedUntil: fx.fxLockedUntil === null ? null : Math.floor(fx.fxLockedUntil.getTime() / 1_000),
            };
        })()
        : null;
    const checkoutToken = identity?.checkoutToken ?? `chk_${nanoid()}`;

    const commitPayload = {
        checkoutToken,
        marketCountry: cartValidation.marketContext?.country,
        checkoutFence: checkoutPolicySnapshot?.authorityFence
            ? { scopes: checkoutPolicySnapshot.authorityFence.scopes, revision: checkoutPolicySnapshot.authorityFence.revision }
            : null,
        checkoutSideEffects: {
            orderCreatedNotification:
                checkoutPolicySnapshot?.orderCreatedNotificationEnabled ?? true,
            metaPurchase: checkoutPolicySnapshot?.metaPurchaseEnabled ?? true,
        },
        existingCustomer: accountOwnerCustomer,
        ...(termsAccepted ? { termsAccepted } : {}),
        orderData: {
            id: orderId,
            customerName: data.customerName,
            customerPhone: data.customerPhone,
            ...contact,
            ...orderShippingAddressColumns(shippingAddress, { name: data.customerName, phone: data.customerPhone }),
            ...orderBillingAddressColumns(billing, { name: data.customerName, phone: data.customerPhone }),
            notes: data.notes,
            attributes: JSON.stringify(attributes),
            // The page's presence (a subfolder only): the buyer's messages speak its language.
            ...(isMarketSubfolder(data.presence) ? { presence: data.presence } : {}),
            attributeUploadKeys: checkoutFileAttributeKeys(appOptions?.apps),
            shippingMethodId: shippingMethod?.id ?? null,
            shippingMethodName: shippingMethod?.name ?? null,
            shippingMethodDescription: shippingMethod?.description ?? null,
            ...orderDeliveryPromise(shippingMethod, { inventoryPool: data.inventoryPool }),
            shippingMethodBaseAmountMinor: shippingMethod?.baseAmountMinor ?? null,
            shippingFeeWaived: shippingMethod?.feeWaived ?? null,
            ...(deliveryPreflight.shippingRate ? { shippingRate: deliveryPreflight.shippingRate } : {}),
            requiresShipping,
            shippingMethodKind: deliveryPreflight.kind,
            pickupAddress: deliveryPreflight.pickup?.address ?? null,
            pickupHours: deliveryPreflight.pickup?.hours ?? null,
            currencyCode: taxQuote.currencyCode,
            currencyDecimalPlaces: taxQuote.decimalPlaces,
            // An order in a market's own currency keeps its locked rate (MARKETS-DESIGN D3).
            ...(orderFx ? { fx: orderFx } : {}),
            subtotalAmountMinor: taxQuote.subtotalMinor,
            shippingAmountMinor: taxQuote.shippingMinor,
            discountAmountMinor: taxQuote.discountMinor,
            taxAmountMinor: taxQuote.taxMinor,
            totalAmountMinor: taxQuote.totalMinor,
            taxLabel: taxQuote.displayLabel,
            pricesIncludeTax: taxQuote.pricesIncludeTax,
            // Cash, invoice, fully-covered and free orders are placed; a gateway order waits for its payment.
            status: paymentMethod === PaymentMethod.COD || settled || deferred
                ? OrderStatus.PENDING
                : OrderStatus.INCOMPLETE,
            paymentMethod,
            // An app's method: how its provider says it is paid, kept for the reports after the app is gone.
            paymentKind: paymentProviders.recordedPaymentKind(paymentMethod),
            paymentStatus: settled
                ? PaymentStatus.PAID
                : giftCardsApplied ? PaymentStatus.PARTIAL : PaymentStatus.UNPAID,
            paidAmountMinor: giftCardTender.appliedTotalMinor,
            balanceDueMinor: giftCardTender.amountDueMinor,
            ...(paymentTermsDays !== null ? { paymentTermsDays } : {}),
            fulfillmentStatus: FulfillmentStatus.PENDING,
            inventoryPool: data.inventoryPool,
            inventoryAction: cartValidation.items.some(item => item.inventoryTracked) ? "reserved" : "none",
        },
        items: preparedItems.map((item) => {
            const lineTax = taxQuote.lines.find(
                (line) => line.lineId === item.taxAllocationLineId,
            );
            if (!lineTax) {
                throw new ValidationError("Authoritative tax quote is missing a checkout line. Please retry checkout.");
            }
            return {
                id: item.id,
                taxAllocationLineId: item.taxAllocationLineId,
                cartKey: item.cartKey,
                productId: item.productId,
                variantId: item.variantId,
                quantity: item.quantity,
                productName: item.productName,
                variantLabel: item.variantLabel,
                buyerText: item.buyerText,
                inventoryTracked: item.inventoryTracked,
                productImageMediaId: item.productImageMediaId,
                fulfillmentType: item.fulfillmentType,
                properties: item.properties,
                propertiesPriceMinor: item.propertiesPriceMinor,
                baseUnitPriceMinor: item.baseUnitPriceMinor,
                unitPriceMinor: lineTax.unitPriceMinor,
                lineSubtotalMinor: lineTax.grossAmountMinor,
                discountAmountMinor: lineTax.discountMinor,
                /** The bundle saving in `discountAmountMinor`; 0 when promotions priced the order. */
                bundleDiscountMinor: bundleDiscountByLine.get(item.taxAllocationLineId) ?? 0,
                taxableAmountMinor: lineTax.taxableAmountMinor,
                taxAmountMinor: lineTax.taxMinor,
            };
        }),
        promotion: pricing.discount.snapshot,
        ...(pricing.appDiscounts.length > 0 ? { appDiscounts: pricing.appDiscounts } : {}),
        // An app priced it by its method: an order still to be paid online is paid by that method alone.
        ...(pricing.usesPaymentMethod && !settled && paymentProviders.get(paymentMethod) && !deferred ? { pricedForMethod: paymentMethod } : {}),
        ...(pricing.appObjectCommits.length > 0 ? { appObjectCommits: pricing.appObjectCommits } : {}),
        // An app's deposit is the order's own from now on: no app is asked again when the buyer pays.
        ...(due.prepaid && !giftCardsApplied && !deferred && !settled ? { deposit: { nowMinor: due.nowMinor, laterMinor: due.laterMinor } } : {}),
        ...(giftCardsApplied
            ? {
                giftCardRedemptions: giftCardTender.applied.map(({ giftCardId, appliedMinor, card }) => ({
                    giftCardId,
                    appliedMinor,
                    ...(card ? { card } : {}),
                })),
            }
            : {}),
        requestUrl,
        taxQuote,
    };

    return {
        checkoutToken,
        orderId,
        paymentMethod,
        taxQuote,
        commitPayload,
        requiresShipping,
        due,
        depositPlan: depositApplies && !giftCardsApplied && !due.prepaid,
        linePropertiesHashes: await storefrontLinePropertiesHashes(cartValidation),
        giftCardTender,
        shippingMethod,
        appDiscounts: pricing.appDiscounts,
        shippingRates: pricing.shippingRates,
        appCart: pricing.appCart,
    };
}

/** `propertiesHash` per validated line, in cart order (for the quote fingerprint). */
export async function storefrontLinePropertiesHashes(
    cartValidation: Pick<StorefrontCartValidationResult, "items">,
): Promise<string[]> {
    // The purchase options are part of the line's identity (a subscription line is not the one-time line).
    // An expanded bundle's component answers for the buyer's line: its inputs are the bundle's.
    return Promise.all(cartValidation.items.map((item) => linePropertiesHash(lineIdentityProperties(
        item.bundle?.kind === "expand" && item.bundle.canonicalProperties ? item.bundle.canonicalProperties : item.canonicalProperties,
        (item.purchaseOptions ?? []).map((option) => option.id),
    ))));
}

/** Delivery preflight in the decimal HTTP contract. */
export function presentStorefrontDeliveryPreflight(
    delivery: StorefrontDeliveryPreflightResult,
    decimalPlaces: number,
    inventoryPool?: string | null,
) {
    const { shippingMinor, address: _address, fulfilment: _fulfilment, shippingMethod, ...rest } = delivery;
    return {
        ...rest,
        shippingMethod: shippingMethod && withExpectedDelivery(shippingMethod, { inventoryPool }),
        shippingCharge: fromMinor(shippingMinor, decimalPlaces),
    };
}
