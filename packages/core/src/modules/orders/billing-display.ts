// An order's addresses for display (browser safe: the dashboard, the CSV
// export, its papers and messages): where it goes, and who is billed (the
// shipping address when it bills, else the billing snapshot, else none).
import { formatAddressInline, type DisplayAddress } from "@scalius/shared/address";
import type { OrderBillingAddressFields, OrderShippingAddressFields } from "./types";

/** The snapshot as a display address (`formatAddressInline`). */
export function orderDisplayAddress(fields: Partial<OrderShippingAddressFields>): DisplayAddress {
    return {
        countryCode: fields.shippingCountryCode ?? null,
        line1: fields.shippingAddress ?? null,
        line2: fields.shippingAddressLine2 ?? null,
        dependentLocality: fields.shippingDependentLocality ?? null,
        locality: fields.shippingLocality ?? null,
        adminArea: fields.shippingAdminArea ?? null,
        postalCode: fields.shippingPostalCode ?? null,
        city: fields.city ?? null,
        zone: fields.zone ?? null,
        area: fields.area ?? null,
        cityName: fields.cityName ?? null,
        zoneName: fields.zoneName ?? null,
        areaName: fields.areaName ?? null,
    };
}

/**
 * The billing address to show, or null when the order has none: the
 * shipping address when it bills, else the billing snapshot.
 */
export function orderBillingDisplayAddress(
    row: Partial<OrderBillingAddressFields> & Partial<OrderShippingAddressFields>,
): DisplayAddress | null {
    if (row.billingSameAsShipping === true) {
        if (!row.shippingAddress?.trim() && !row.shippingCountryCode) return null;
        return orderDisplayAddress(row);
    }
    if (!row.billingCountryCode) return null;
    return {
        countryCode: row.billingCountryCode,
        line1: row.billingAddress ?? null,
        line2: row.billingAddressLine2 ?? null,
        dependentLocality: row.billingDependentLocality ?? null,
        locality: row.billingLocality ?? null,
        adminArea: row.billingAdminArea ?? null,
        postalCode: row.billingPostalCode ?? null,
    };
}

/** One line, or null without a billing address. */
export function formatOrderBillingAddress(
    row: Partial<OrderBillingAddressFields> & Partial<OrderShippingAddressFields>,
    options: { countryName?: (code: string) => string } = {},
): string | null {
    const address = orderBillingDisplayAddress(row);
    return address ? formatAddressInline(address, options) : null;
}
