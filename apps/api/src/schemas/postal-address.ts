// The one postal address shape of the stable app API (audit L3): the fields
// of the sealed representation's `PostalAddress` (`orders.get` shipping and
// billing addresses, `@scalius/shared/events`), with the store's delivery
// place ids only under `placeIds` (up to three optional levels of the store's
// own delivery-place hierarchy, whose meaning a regional pack defines). Every
// stable input that takes an address takes this.
import { z } from "@hono/zod-openapi";

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

/** The store's delivery place ids, where its delivery zones use them. */
export const placeIdsInputSchema = z.object({
  city: z.string().trim().min(1).max(180).nullable().optional(),
  zone: z.string().trim().min(1).max(180).nullable().optional(),
  area: z.string().trim().min(1).max(180).nullable().optional(),
}).strict().openapi({ description: "The store's own delivery places: up to three optional levels (`city`, `zone`, `area`) whose meaning a regional pack defines. Leave it out, or a level null, where the store has none." });

/** The address lines: what a resource's own contact does not already carry. */
export const postalAddressLinesInputSchema = z.object({
  countryCode: z.string().trim().length(2).openapi({ description: "ISO 3166-1 alpha-2." }),
  company: optionalText(100),
  line1: z.string().trim().min(1).max(500),
  line2: optionalText(200),
  dependentLocality: optionalText(120),
  locality: optionalText(120),
  adminArea: optionalText(120),
  postalCode: optionalText(20),
  placeIds: placeIdsInputSchema.optional(),
}).strict();

/** A full postal address: the lines plus the recipient's name and phone. */
export const postalAddressInputSchema = postalAddressLinesInputSchema.extend({
  name: optionalText(100),
  phone: z.string().trim().max(32).nullable().optional(),
}).strict();

export type PostalAddressInput = z.output<typeof postalAddressInputSchema>;

/**
 * An order's billing address: the lines with the billing name (the contact
 * when left out); `line1` may be left out for a minimal one (the country,
 * region and postal code a country's rules ask for).
 */
export const orderBillingAddressInputSchema = postalAddressLinesInputSchema.extend({
  name: optionalText(100),
  line1: z.string().trim().max(500).nullable().optional(),
}).strict();

type PostalAddressLines = z.output<typeof postalAddressLinesInputSchema>;
type OrderBillingAddressLines = z.output<typeof orderBillingAddressInputSchema>;

/** The order core's flat shipping fields of a stable address (place ids under `placeIds`). */
export function orderShippingFieldsOf(address: PostalAddressLines | null) {
  return {
    shippingCountryCode: address?.countryCode ?? null,
    shippingAddress: address?.line1 ?? null,
    shippingAddressLine2: address?.line2 ?? null,
    shippingDependentLocality: address?.dependentLocality ?? null,
    shippingLocality: address?.locality ?? null,
    shippingAdminArea: address?.adminArea ?? null,
    shippingPostalCode: address?.postalCode ?? null,
    shippingCompany: address?.company ?? null,
    city: address?.placeIds?.city ?? null,
    zone: address?.placeIds?.zone ?? null,
    area: address?.placeIds?.area ?? null,
  };
}

/**
 * The order core's flat billing fields of a stable billing address: null
 * means the shipping address bills (an order that ships nothing then has
 * none).
 */
export function orderBillingFieldsOf(address: OrderBillingAddressLines | null) {
  if (!address) return { billingSameAsShipping: null };
  return {
    billingSameAsShipping: false,
    billingCountryCode: address.countryCode,
    billingName: address.name ?? null,
    billingCompany: address.company ?? null,
    billingAddress: address.line1 ?? null,
    billingAddressLine2: address.line2 ?? null,
    billingDependentLocality: address.dependentLocality ?? null,
    billingLocality: address.locality ?? null,
    billingAdminArea: address.adminArea ?? null,
    billingPostalCode: address.postalCode ?? null,
  };
}
