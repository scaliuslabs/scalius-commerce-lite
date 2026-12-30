// What an unsent order's delivery costs at another address, and the order's
// money once it takes that charge. The offer is what checkout would charge the
// order's own lines there (zone precedence, shipping profiles, free-over
// amounts); staff, an agent or an app decides, and the charge never moves by
// itself.
import { inArray } from "drizzle-orm";
import { addressCountry } from "@scalius/shared/place-fields";
import type { Database } from "@scalius/database/client";
import {
    DEFAULT_SHIPPING_PROFILE_ID,
    products,
    productVariants,
    shippingProfiles,
    orders,
} from "@scalius/database/schema";
import { getDecimalPlaces } from "@scalius/shared/currency";
import type { DeliveryDays } from "@scalius/shared/delivery-promise";
import { fromMinor } from "@scalius/shared/money";
import { invertFxRate, type PresentmentMoney } from "@scalius/shared/presentment";
import {
    deliveryRateInCurrency,
    listDeliveryRatesForDestination,
    priceDeliveryOption,
    shippingWeightGrams,
    type DeliveryDestination,
    type ShippingLine,
} from "../../delivery";
import { ConflictError } from "../../../errors";
import { readStoreCurrency } from "../../markets";
import { priceIncrementForCurrency } from "../../settings";
import { taxAtFrozenRates } from "../../tax";
import type { OrderPriceMode } from "./changed-order-money";
import type { EditableOrder } from "./order-edit-read";
import type { PlacedDeliveryMethod } from "./placed-delivery";

type OrderRow = typeof orders.$inferSelect;

/** Why an order's total can't change although its address can: what locks its items (`orderItemsLockSql`), and what is the delivery's own. */
export const DELIVERY_CHARGE_LOCKS = ["invoice", "held", "paying", "refunding", "tax", "inventory", "discount", "cash"] as const;
export type DeliveryChargeLock = (typeof DELIVERY_CHARGE_LOCKS)[number];

/** The delivery method an address gets, at what checkout charges the order's lines there. */
export interface OfferedDelivery {
    methodId: string;
    methodName: string;
    methodDescription: string | null;
    /** How many days it takes; null promises nothing. */
    deliveryDays: DeliveryDays | null;
    /** The fee before its free-over amount, as an order keeps it. */
    baseMinor: number;
    amountMinor: number;
}

/** The delivery charge of an order whose new address belongs to another method. */
export interface DeliveryChargeChange {
    /** The order's currency, of every amount here. */
    currencyCode: string;
    currentMinor: number;
    currentMethodName: string | null;
    /** Null: no delivery method serves the address. */
    offered: OfferedDelivery | null;
}

interface ChargedLine {
    productId: string | null;
    variantId: string | null;
    quantity: number;
    unitPriceMinor: number;
    fulfillmentType: string | null;
}

/** The order's shipped lines as the shipping-profile rule reads them, with today's weights and profiles. */
export async function shippingLinesOf(db: Database, lines: readonly ChargedLine[]): Promise<ShippingLine[]> {
    const shipped = lines.filter((line) => line.fulfillmentType === "ship");
    const productIds = [...new Set(shipped.flatMap((line) => line.productId ?? []))];
    const variantIds = [...new Set(shipped.flatMap((line) => line.variantId ?? []))];
    if (productIds.length === 0) return [];
    const [productRows, variantRows, profiles] = await Promise.all([
        db.select({ id: products.id, profileId: products.shippingProfileId, freeDelivery: products.freeDelivery })
            .from(products).where(inArray(products.id, productIds)),
        variantIds.length === 0 ? [] : db.select({ id: productVariants.id, weight: productVariants.weight })
            .from(productVariants).where(inArray(productVariants.id, variantIds)),
        db.select({ id: shippingProfiles.id, grams: shippingProfiles.defaultWeightGrams }).from(shippingProfiles),
    ]);
    const product = new Map(productRows.map((row) => [row.id, row]));
    const weight = new Map(variantRows.map((row) => [row.id, row.weight]));
    const profileGrams = new Map(profiles.map((row) => [row.id, row.grams]));
    return shipped.map((line) => {
        const of = product.get(line.productId ?? "");
        return {
            shippingProfileId: of?.profileId ?? null,
            freeDelivery: of?.freeDelivery === true,
            weightGrams: shippingWeightGrams(
                weight.get(line.variantId ?? ""),
                profileGrams.get(of?.profileId ?? "") ?? profileGrams.get(DEFAULT_SHIPPING_PROFILE_ID) ?? null,
            ),
            unitPriceMinor: line.unitPriceMinor,
            quantity: line.quantity,
        };
    });
}

/** The order's currency for shop-currency fees: the rate it was placed at (`fx_rate` is shop units per order unit). */
function orderPresentment(order: Pick<OrderRow, "currencyCode" | "currencyDecimalPlaces" | "shopCurrency" | "fxRate">, incrementMinor: number): PresentmentMoney | null {
    if (order.currencyCode === order.shopCurrency) return null;
    return {
        currencyCode: order.currencyCode,
        decimalPlaces: order.currencyDecimalPlaces,
        incrementMinor,
        shopCurrencyCode: order.shopCurrency,
        shopDecimalPlaces: getDecimalPlaces(order.shopCurrency),
        rate: invertFxRate(order.fxRate),
        fxSource: "order",
        fxAsOf: null,
        lockMinutes: 0,
    };
}

export const deliveryDestinationOf = (address: {
    shippingCountryCode?: string | null;
    city?: string | null;
    zone?: string | null;
    area?: string | null;
    shippingAdminArea?: string | null;
    shippingPostalCode?: string | null;
}): DeliveryDestination => ({
    countryCode: addressCountry(address.shippingCountryCode),
    city: address.city ?? null,
    zone: address.zone ?? null,
    area: address.area ?? null,
    adminArea: address.shippingAdminArea ?? null,
    postalCode: address.shippingPostalCode ?? null,
});

/**
 * The delivery charge the order would have at `to`, when that address belongs
 * to another delivery method than the order's; null when it does not (the
 * same zone, a pickup, nothing to ship).
 * Compared with the saved order whatever a draft already chose. A charge staff
 * set by hand has no method: only an address in another zone brings an offer.
 */
export async function deliveryChargeAt(
    db: Database,
    order: OrderRow,
    to: DeliveryDestination,
    lines: readonly ChargedLine[],
): Promise<DeliveryChargeChange | null> {
    if (order.requiresShipping === false || order.shippingMethodKind === "pickup") return null;
    const ratesAt = async (destination: DeliveryDestination) =>
        // A carrier's own quote needs its parcel and its answer: such a method is offered only at checkout.
        (await listDeliveryRatesForDestination(db, destination)).filter((rate) => rate.kind === "delivery" && (!rate.rateSource || rate.rateSource === "flat"));
    const there = await ratesAt(to);
    if (order.shippingMethodId && there.some((rate) => rate.id === order.shippingMethodId)) return null;
    if (!order.shippingMethodId) {
        const here = await ratesAt(deliveryDestinationOf(order));
        const ids = (rates: typeof here) => rates.map((rate) => rate.id).sort().join();
        if (ids(here) === ids(there)) return null;
    }
    const store = await readStoreCurrency(db);
    const money = orderPresentment(order, priceIncrementForCurrency(store, order.currencyCode));
    const shipped = await shippingLinesOf(db, lines);
    if (shipped.length === 0) return null;
    const name = order.shippingMethodName?.trim().toLowerCase();
    const priced = there.flatMap((rate) => {
        const charge = priceDeliveryOption(deliveryRateInCurrency(rate, money), shipped);
        return charge ? [{ rate, charge }] : [];
    });
    // The same service there ("Express"), else the method a new order gets.
    const pick = priced.find(({ rate }) => rate.name.trim().toLowerCase() === name) ?? priced[0];
    return {
        currencyCode: order.currencyCode,
        currentMinor: order.shippingAmountMinor,
        currentMethodName: order.shippingMethodName,
        offered: pick ? {
            methodId: pick.rate.id,
            methodName: pick.rate.name,
            methodDescription: pick.rate.description,
            deliveryDays: pick.rate.deliveryDays,
            baseMinor: pick.charge.baseMinor,
            amountMinor: pick.charge.chargeMinor,
        } : null,
    };
}

/** The order's method columns once it takes the offer. */
export const offeredMethodColumns = (offered: OfferedDelivery): PlacedDeliveryMethod => ({
    shippingMethodId: offered.methodId,
    shippingMethodName: offered.methodName,
    shippingMethodDescription: offered.methodDescription,
    deliveryDays: offered.deliveryDays,
    shippingMethodBaseAmountMinor: offered.baseMinor,
    shippingMethodKind: "delivery" as const,
});

/** A discount pays for this delivery: its amount belongs to that discount's record, and the buyer was promised it. */
const DELIVERY_DISCOUNTED_REASON = "delivery_discounted";

/** The order's delivery at another charge, taxed at the rates it was placed with. `gone`: nothing ships any more, so nothing is paid or taken off for it. */
export function deliveryTaxAt(order: Pick<EditableOrder, "row" | "tax">, amountMinor: number, gone: boolean, mode: OrderPriceMode) {
    const frozen = order.tax?.rates.shipping;
    const components = frozen?.components ?? [];
    const discountMinor = frozen?.discountMinor ?? 0;
    if (!gone && amountMinor === order.row.shippingAmountMinor) {
        return { amountMinor, discountMinor, taxMinor: components.reduce((sum, component) => sum + component.amountMinor, 0), components };
    }
    if (!gone && discountMinor > 0) throw new ConflictError("A discount pays for this order's delivery, so its delivery charge can't change.", { reason: DELIVERY_DISCOUNTED_REASON });
    const tax = taxAtFrozenRates(amountMinor, components, mode.pricesIncludeTax, mode.priceIncrementMinor);
    return { amountMinor, discountMinor: 0, taxMinor: tax.taxMinor, components: tax.components };
}

/** A delivery change as the order's timeline keeps it, in the order's currency. */
export const deliveryTimelineData = (order: Pick<OrderRow, "shippingAmountMinor" | "currencyDecimalPlaces">, nextMinor: number, methodName: string | null) =>
    nextMinor === order.shippingAmountMinor ? {} : {
        delivery: {
            from: fromMinor(order.shippingAmountMinor, order.currencyDecimalPlaces),
            to: fromMinor(nextMinor, order.currencyDecimalPlaces),
            ...(methodName ? { method: methodName } : {}),
        },
    };
