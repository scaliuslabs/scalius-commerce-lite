// Customers & marketing writes: tags (one customer, or many from the list),
// a staff consent record, and saved segments. Each returns the API payload;
// screens refresh the queries they show.
import {
  deleteApiV1AdminCustomersByIdAddressesByAddressId,
  deleteApiV1AdminCustomersByIdPaymentMethodsByMethodId,
  deleteApiV1AdminCustomersSegmentsBySegmentId,
  postApiV1AdminCustomersByIdAddresses,
  postApiV1AdminCustomersByIdAddressesByAddressIdDefault,
  postApiV1AdminCustomersByIdAddressesByAddressIdDefaultBilling,
  putApiV1AdminCustomersByIdAddressesByAddressId,
  postApiV1AdminCustomersSegments,
  postApiV1AdminCustomersTagsBulk,
  putApiV1AdminCustomersById,
  putApiV1AdminCustomersByIdMarketing,
  putApiV1AdminCustomersByIdTags,
  putApiV1AdminCustomersSegmentsBySegmentId,
} from "@scalius/api-client/sdk";
import { apiData, type ApiBody } from "../api";

export type BulkCustomerTagsBody = ApiBody<typeof postApiV1AdminCustomersTagsBulk>;
export type CustomerConsentBody = ApiBody<typeof putApiV1AdminCustomersByIdMarketing>;
export type CustomerSegmentBody = ApiBody<typeof postApiV1AdminCustomersSegments>;

/** Adds and/or removes up to 10 tags on up to 500 customers in one request. */
export const bulkUpdateCustomerTags = (body: BulkCustomerTagsBody) =>
  apiData(postApiV1AdminCustomersTagsBulk({ body }));

/** Replaces one customer's tags; resolves with the tags as stored. */
export const saveCustomerTags = async (id: string, tags: string[]) => {
  const { customer } = await apiData(putApiV1AdminCustomersByIdTags({ path: { id }, body: { tags } }));
  return { tags: customer.tags };
};

/** Records consent a customer gave (or withdrew) outside the store; resolves with the new consent payload. */
export const setCustomerConsent = (id: string, body: CustomerConsentBody) =>
  apiData(putApiV1AdminCustomersByIdMarketing({ path: { id }, body }));

/**
 * Marks a customer tax exempt (or not). The number is kept only while exempt;
 * resolves with the exemption as stored.
 */
export const saveCustomerTaxExemption = async (id: string, body: { taxExempt: boolean; taxExemptionId: string | null }) => {
  const { customer } = await apiData(putApiV1AdminCustomersById({ path: { id }, body }));
  return { taxExempt: customer.taxExempt, taxExemptionId: customer.taxExemptionId };
};

/** Detaches a saved payment method at its provider and removes it; resolves with the customer's remaining methods. */
export const removeCustomerPaymentMethod = (id: string, methodId: string) =>
  apiData(deleteApiV1AdminCustomersByIdPaymentMethodsByMethodId({ path: { id, methodId } }));

export const createCustomerSegment = (body: CustomerSegmentBody) =>
  apiData(postApiV1AdminCustomersSegments({ body }));

/**
 * Saves what changed in a segment at the revision it was loaded at (409 when someone saved first). Rules sent
 * replace the saved ones, so an end of a range the draft leaves open is sent as null: taken off.
 */
export const updateCustomerSegment = (segmentId: string, expectedRevision: number, { definition, ...body }: Partial<CustomerSegmentBody>) => {
  const conditions = definition?.conditions.map((condition) =>
    condition.field === "amount_spent" || condition.field === "orders_count" ? { min: null, max: null, ...condition } : condition);
  return apiData(putApiV1AdminCustomersSegmentsBySegmentId({
    path: { segmentId },
    body: { expectedRevision, ...body, ...(definition && conditions ? { definition: { ...definition, conditions } } : {}) },
  }));
};

/** Refused (409) while a discount is limited to the segment. */
export const deleteCustomerSegment = (segmentId: string) =>
  apiData(deleteApiV1AdminCustomersSegmentsBySegmentId({ path: { segmentId } }));

export type CustomerAddressBody = ApiBody<typeof postApiV1AdminCustomersByIdAddresses>;

/** The address book: a write resolves with the saved address (a delete with nothing). */
export const createCustomerAddress = (id: string, body: CustomerAddressBody) =>
  apiData(postApiV1AdminCustomersByIdAddresses({ path: { id }, body }));

export const updateCustomerAddress = (id: string, addressId: string, body: CustomerAddressBody) =>
  apiData(putApiV1AdminCustomersByIdAddressesByAddressId({ path: { id, addressId }, body }));

export const setDefaultCustomerAddress = (id: string, addressId: string) =>
  apiData(postApiV1AdminCustomersByIdAddressesByAddressIdDefault({ path: { id, addressId } }));

/** Without a default billing address, the default address bills too. */
export const setDefaultBillingCustomerAddress = (id: string, addressId: string) =>
  apiData(postApiV1AdminCustomersByIdAddressesByAddressIdDefaultBilling({ path: { id, addressId } }));

/** When the default goes, the most recently changed other address becomes the default. */
export const deleteCustomerAddress = (id: string, addressId: string) =>
  apiData(deleteApiV1AdminCustomersByIdAddressesByAddressId({ path: { id, addressId } }));
