// The contact and address columns of an order, and which of them an edit changes:
// the details edit and the items edit name them alike on the timeline.
import type { orders } from "@scalius/database/schema";

export const ORDER_DETAIL_FIELDS = [
    "customerName",
    "customerPhone",
    "customerEmail",
    "shippingAddress",
    "shippingAddressLine2",
    "shippingCountryCode",
    "shippingDependentLocality",
    "shippingLocality",
    "shippingAdminArea",
    "shippingPostalCode",
    "shippingCompany",
    "shippingName",
    "shippingPhone",
    "shippingValidationSkipped",
    "city",
    "zone",
    "area",
    "billingSameAsShipping",
    "billingName",
    "billingCompany",
    "billingAddress",
    "billingAddressLine2",
    "billingCountryCode",
    "billingDependentLocality",
    "billingLocality",
    "billingAdminArea",
    "billingPostalCode",
    "billingPhone",
    "billingValidationSkipped",
] as const;

export function changedOrderDetails(order: typeof orders.$inferSelect, next: object): string[] {
    return ORDER_DETAIL_FIELDS.filter((field) =>
        field in next && (order[field] ?? null) !== ((next as Record<string, unknown>)[field] ?? null));
}
