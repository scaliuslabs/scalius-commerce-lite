// What the store itself asks for delivering an order's lines to its address:
// the options a buyer would be offered at checkout, each at the charge
// checkout takes (zone precedence, shipping profiles, free-over amounts, a
// courier's own quote). Read only when an app leaves the price to the store
// (`shippingMinor: "store"`), so a typed charge costs no read more.
import type { Database } from "@scalius/database/client";
import type { CheckoutRateOption } from "@scalius/shared/checkout-app-facts";
import type { PricingCurrency } from "@scalius/shared/currency-policy";
import { DELIVERY_HIERARCHY_COUNTRY } from "@scalius/shared/markets";
import { shopPresentment } from "@scalius/shared/presentment";
import {
    deliveryOptionBaseLines,
    listDeliveryRatesForDestination,
    priceDeliveryOption,
    resolveCalculatedDeliveryRates,
    selectActiveDeliveryLocationRows,
    type ActiveDeliveryLocationRow,
    type CalculatedRateOptions,
    type DeliveryRateRow,
} from "../../delivery";
import { shippingLinesOf } from "./delivery-charge";

/** One of the store's options for an address, with the courier service that priced it. */
export interface StoreDeliveryOption extends CheckoutRateOption {
    service: string | null;
}

export interface StoreDeliveryInput {
    /** Where it ships; null for a pickup, which is offered without an address. */
    destination: { countryCode: string; city?: string | null; zone?: string | null; area?: string | null; adminArea?: string | null; postalCode?: string | null } | null;
    cityName: string | null;
    lines: ReadonlyArray<{ productId: string; variantId: string; quantity: number; unitPriceMinor: number; physical: boolean }>;
    currency: PricingCurrency;
    cod: boolean;
}

export async function storeDeliveryOptions(db: Database, input: StoreDeliveryInput, calculated?: CalculatedRateOptions): Promise<StoreDeliveryOption[]> {
    const { destination } = input;
    const shipped = input.lines.filter((line) => line.physical);
    const [offered, lines] = await Promise.all([
        listDeliveryRatesForDestination(db, destination),
        shippingLinesOf(db, shipped.map((line) => ({ ...line, fulfillmentType: "ship" }))),
    ]);
    let rows: DeliveryRateRow[] = offered.filter((row) => destination || row.kind === "pickup");
    if (destination && rows.some((row) => row.rateSource && row.rateSource !== "flat")) {
        const locationRows = destination.countryCode === DELIVERY_HIERARCHY_COUNTRY
            ? await selectActiveDeliveryLocationRows(db, { city: destination.city ?? "", zone: destination.zone ?? "", area: destination.area }) as ActiveDeliveryLocationRow[]
            : [];
        rows = await resolveCalculatedDeliveryRates({
            db,
            rows,
            locationRows,
            money: shopPresentment(input.currency),
            // The parcel an option's own fee prices, as checkout quotes it.
            parcelFor: (row) => {
                const base = deliveryOptionBaseLines(row, lines);
                return {
                    lines: base.map((line) => {
                        const { variantId, quantity, unitPriceMinor } = shipped[lines.indexOf(line)]!;
                        return { variantId, quantity, unitPriceMinor, weightGrams: line.weightGrams };
                    }),
                    weightGrams: base.reduce((sum, line) => sum + line.weightGrams * line.quantity, 0),
                };
            },
            request: {
                destination: {
                    country: destination.countryCode, adminArea: destination.adminArea ?? null, city: input.cityName, postalCode: destination.postalCode ?? null,
                    placeIds: { city: destination.city ?? null, zone: destination.zone ?? null, area: destination.area ?? null },
                },
                origin: null,
                parcel: { lines: [], weightGrams: 0 },
                currency: input.currency.code, decimalPlaces: input.currency.decimalPlaces, cod: input.cod,
            },
            options: calculated,
        });
    }
    return rows.flatMap((row) => {
        const charge = priceDeliveryOption(row, lines);
        // A profile's rates refuse these lines (too heavy): the buyer is not offered it either.
        return charge ? [{
            rateId: row.id,
            name: row.name.trim(),
            kind: row.kind === "pickup" ? "pickup" as const : "delivery" as const,
            amountMinor: charge.chargeMinor,
            baseAmountMinor: charge.baseMinor,
            waived: charge.waived,
            shares: charge.shares.map(({ profileId, baseMinor, waived }) => ({ profileId, baseMinor, waived })),
            service: row.rateChosen ?? row.rateService ?? null,
        }] : [];
    });
}
