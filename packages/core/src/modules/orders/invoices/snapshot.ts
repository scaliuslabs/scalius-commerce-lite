import {
  ServiceUnavailableError,
  ValidationError,
} from "@scalius/core/errors";
import { type BusinessInfo, normalizeBusinessEmail } from "../../settings";
import { INVOICE_RENDER_VERSION, type InvoiceOrderItemSnapshot, type InvoiceOrderSnapshot, type InvoiceRenderVersion, type OrderPaperDocument } from "./document";

/**
 * 1: the original shape. 2: item lines may carry `properties`. 3: the order
 * may carry `paymentTerms`. 4: the order may carry `taxExemption`. 5: a line's
 * properties carry their key, type and value. 6: the order may carry the
 * apps' checkout answers and their words. 7: a line's app add-ons are its
 * `addOns` (exact, from its real lines), never among its properties. 8: the
 * order may carry its add-on summary rows (`addOnRows`). All read the same
 * way; an older snapshot simply has no buyer inputs, terms, exemption,
 * answers, add-on list or add-on rows, and prints its line words as it froze them.
 */
export const INVOICE_SNAPSHOT_SCHEMA_VERSION = 9 as const;

export interface StoredInvoiceSnapshot {
  schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | typeof INVOICE_SNAPSHOT_SCHEMA_VERSION;
  renderVersion: InvoiceRenderVersion;
  invoiceNumber: number;
  formattedNumber: string;
  prefix: string;
  issuedAt: number;
  businessInfo: BusinessInfo;
  order: InvoiceOrderSnapshot;
}

/** An order's invoice as the store reads it: its papers' document, with every business detail. */
export interface InvoiceDocument extends OrderPaperDocument {
  businessInfo: BusinessInfo;
}

export function formatInvoiceNumber(prefix: string, number: number): string {
  return `${prefix}-${String(number).padStart(5, "0")}`;
}

export function stableInvoiceStringify(value: unknown): string {
  if (value == null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(stableInvoiceStringify).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) =>
      `${JSON.stringify(key)}:${stableInvoiceStringify(record[key])}`,
    )
    .join(",")}}`;
}

export async function hashInvoiceContent(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function timestamp(value: unknown): string | number {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number" || typeof value === "string") return value;
  throw new ServiceUnavailableError(
    "Order timestamp is unavailable for invoice rendering.",
  );
}

export function snapshotInvoiceOrder(
  order: InvoiceOrderSnapshot,
): InvoiceOrderSnapshot {
  return {
    id: order.id,
    orderNumber: order.orderNumber ?? null,
    version: order.version,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    customerEmail: order.customerEmail,
    customerId: order.customerId,
    shippingAddress: order.shippingAddress,
    shippingAddressLine2: order.shippingAddressLine2 ?? null,
    shippingCountryCode: order.shippingCountryCode ?? null,
    shippingDependentLocality: order.shippingDependentLocality ?? null,
    shippingLocality: order.shippingLocality ?? null,
    shippingAdminArea: order.shippingAdminArea ?? null,
    shippingPostalCode: order.shippingPostalCode ?? null,
    shippingCompany: order.shippingCompany ?? null,
    shippingName: order.shippingName ?? null,
    shippingPhone: order.shippingPhone ?? null,
    billingSameAsShipping: order.billingSameAsShipping === true,
    billingName: order.billingName ?? null,
    billingCompany: order.billingCompany ?? null,
    billingAddress: order.billingAddress ?? null,
    billingAddressLine2: order.billingAddressLine2 ?? null,
    billingCountryCode: order.billingCountryCode ?? null,
    billingDependentLocality: order.billingDependentLocality ?? null,
    billingLocality: order.billingLocality ?? null,
    billingAdminArea: order.billingAdminArea ?? null,
    billingPostalCode: order.billingPostalCode ?? null,
    city: order.city,
    zone: order.zone,
    area: order.area,
    cityName: order.cityName,
    zoneName: order.zoneName,
    areaName: order.areaName,
    totalAmount: order.totalAmount,
    shippingCharge: order.shippingCharge,
    discountAmount: order.discountAmount,
    currencyCode: order.currencyCode,
    currencyDecimalPlaces: order.currencyDecimalPlaces,
    subtotalAmountMinor: order.subtotalAmountMinor,
    shippingAmountMinor: order.shippingAmountMinor,
    shippingMethodId: order.shippingMethodId ?? null,
    shippingMethodName: order.shippingMethodName ?? null,
    shippingMethodDescription: order.shippingMethodDescription ?? null,
    shippingMethodBaseAmountMinor: order.shippingMethodBaseAmountMinor ?? null,
    shippingFeeWaived: order.shippingFeeWaived ?? null,
    discountAmountMinor: order.discountAmountMinor,
    taxAmountMinor: order.taxAmountMinor,
    totalAmountMinor: order.totalAmountMinor,
    taxLabel: order.taxLabel,
    pricesIncludeTax: order.pricesIncludeTax,
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    fulfillmentStatus: order.fulfillmentStatus,
    paidAmount: order.paidAmount,
    balanceDue: order.balanceDue,
    refundedAmount: order.refundedAmount ?? 0,
    discounts: (order.discounts ?? []).map((discount) => ({
      name: discount.name,
      code: discount.code,
      ...(discount.kind ? { kind: discount.kind } : {}),
      amount: discount.amount,
      shippingAmount: discount.shippingAmount ?? 0,
    })),
    paymentTerms: order.paymentTerms
      ? { kind: "net", days: order.paymentTerms.days, dueAt: order.paymentTerms.dueAt }
      : null,
    taxExemption: order.taxExemption ? { exemptionId: order.taxExemption.exemptionId ?? null } : null,
    ...(order.appAnswers && Object.keys(order.appAnswers).length > 0
      ? { appAnswers: { ...order.appAnswers }, attributeApps: order.attributeApps ?? [] }
      : {}),
    ...(order.addOnRows?.length
      ? { addOnRows: order.addOnRows.map(({ appId, title, amountMinor, details, folded }) => ({ appId, title, amountMinor, ...(details?.length ? { details: [...details] } : {}), ...(folded ? { folded } : {}) })) }
      : {}),
    ...(order.charges?.length ? { charges: order.charges.map(({ title, amountMinor }) => ({ title, amountMinor })) } : {}),
    createdAt: timestamp(order.createdAt),
    updatedAt: timestamp(order.updatedAt),
    items: order.items.map((item) => ({
      id: item.id,
      productId: item.productId,
      variantId: item.variantId,
      quantity: item.quantity,
      price: item.price,
      productName: item.productName,
      variantLabel: item.variantLabel,
      ...(item.buyerText ? { buyerText: item.buyerText } : {}),
      unitPriceMinor: item.unitPriceMinor ?? null,
      lineSubtotalMinor: item.lineSubtotalMinor ?? null,
      discountAmountMinor: item.discountAmountMinor ?? null,
      taxableAmountMinor: item.taxableAmountMinor ?? null,
      taxAmountMinor: item.taxAmountMinor ?? null,
      returnedQuantity: item.returnedQuantity ?? 0,
      ...(item.properties?.length
        ? {
          properties: item.properties.map((property) => ({
            key: property.key,
            type: property.type,
            value: property.value,
            label: property.label,
            displayValue: property.displayValue,
            priceMinor: property.priceMinor,
          })),
        }
        : {}),
      ...(item.addOns?.length
        ? { addOns: item.addOns.map(({ appId, title, totalMinor, amountMinor, per }) => ({ appId, title, totalMinor, amountMinor, per })) }
        : {}),
    })),
  };
}

export function validateInvoiceBusinessInfo(
  businessInfo: BusinessInfo,
): BusinessInfo {
  if (!businessInfo.companyName.trim() && !businessInfo.legalName.trim()) {
    throw new ValidationError(
      "Add a company or legal name in Business settings before issuing an invoice.",
    );
  }
  const prefix = businessInfo.invoicePrefix.trim() || "INV";
  if (prefix.length > 40) {
    throw new ValidationError("Invoice prefix must be 40 characters or fewer.");
  }
  return {
    ...businessInfo,
    email: normalizeBusinessEmail(businessInfo.email),
    invoicePrefix: prefix,
  };
}

export function invoiceSnapshotToDocument(
  snapshot: StoredInvoiceSnapshot,
  contentHash: string,
): InvoiceDocument {
  const order = snapshotInvoiceOrder(snapshot.order);
  return {
    status: "issued",
    order,
    invoiceNumber: snapshot.formattedNumber,
    invoiceNum: snapshot.invoiceNumber,
    businessInfo: snapshot.businessInfo,
    issuedAt: snapshot.issuedAt,
    contentHash,
    renderVersion: snapshot.renderVersion,
    orderVersion: order.version,
  };
}

export async function parseStoredInvoice(row: {
  snapshot: string;
  contentHash: string;
}): Promise<InvoiceDocument> {
  const actualHash = await hashInvoiceContent(row.snapshot);
  if (actualHash !== row.contentHash) {
    throw new ServiceUnavailableError(
      "Issued invoice snapshot failed its integrity check.",
    );
  }
  try {
    return invoiceSnapshotToDocument(
      JSON.parse(row.snapshot) as StoredInvoiceSnapshot,
      row.contentHash,
    );
  } catch {
    throw new ServiceUnavailableError("Issued invoice snapshot is unreadable.");
  }
}
