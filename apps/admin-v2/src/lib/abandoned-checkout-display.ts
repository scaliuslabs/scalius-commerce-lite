import { validateAndFormatPhone } from "@scalius/shared/customer-utils";
import { fromMinor } from "@scalius/shared/money";

export interface AbandonedCheckoutDisplayRecord {
  id: string;
  checkoutId: string | null;
  customerPhone: string | null;
  checkoutData: string;
}

interface AbandonedCheckoutCartItem {
  id: string;
  variantId?: string;
  name: string;
  quantity: number;
  price: number;
  options?: Array<{ name: string; value: string }>;
  /** The option values ("S / Red"), as the order form and the order page name a variant; null without options. */
  variantLabel: string | null;
  /** The buyer inputs on the line (an engraving), as entered. */
  properties?: Array<{ key: string; value: string }>;
  [key: string]: unknown;
}

export interface AbandonedCheckoutCustomerInfo {
  name?: string | null;
  phone?: string | null;
  address?: string | null;
  notes?: string | null;
  email?: string | null;
  location?: string | null;
}

export type AbandonedCheckoutStageVariant = "secondary" | "outline" | "default";

/** Catalog key suffix for how far the customer got (see `stage.*` in i18n/order-list). */
type AbandonedCheckoutStage =
  | "infoCaptured"
  | "cartStarted"
  | "sessionCreated"
  | "paymentNotFinished"
  | "unreadable";

export interface ParsedAbandonedCheckoutDisplay {
  kind: "cart" | "stale_hosted_payment_order" | "unknown";
  stage: AbandonedCheckoutStage;
  variant: AbandonedCheckoutStageVariant;
  items: AbandonedCheckoutCartItem[];
  customerInfo: AbandonedCheckoutCustomerInfo;
  total: number;
  /** What `total` and the items are in; null when an older snapshot did not say (the store's). */
  currencyCode: string | null;
  orderId: string | null;
  paymentMethod: string | null;
  paymentStatus: string | null;
  paidAmount: number | null;
  balanceDue: number | null;
}

export function formatAbandonedCheckoutId(value: string | null | undefined): string {
  const normalized = value?.trim() ?? "";
  if (!normalized) return "—";

  const compact = normalized.replace(/^chk_session_/i, "") || normalized;
  if (compact.length <= 16) return compact;
  return `${compact.slice(0, 7)}…${compact.slice(-5)}`;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asValidPhone(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length > 32) return null;

  try {
    return validateAndFormatPhone(value);
  } catch {
    return null;
  }
}

function readableLocation(data: Record<string, unknown>): string | null {
  const parts = [
    asString(data.areaName),
    asString(data.zoneName),
    asString(data.cityName),
  ].filter((value): value is string => Boolean(value));

  const uniqueParts = [...new Set(parts)];
  return uniqueParts.length > 0 ? uniqueParts.join(", ") : null;
}

function parseCartItems(value: unknown): AbandonedCheckoutCartItem[] {
  return Array.isArray(value)
    ? value.flatMap((item): AbandonedCheckoutCartItem[] => {
        const candidate = asObject(item);
        if (!candidate || !(
            typeof candidate.id === "string" &&
            typeof candidate.name === "string" &&
            typeof candidate.quantity === "number" &&
            Number.isFinite(candidate.quantity) &&
            candidate.quantity > 0 &&
            typeof candidate.price === "number" &&
            Number.isFinite(candidate.price) &&
            candidate.price >= 0
        )) return [];

        const options = Array.isArray(candidate.options)
          ? candidate.options.flatMap((option) => {
              const parsed = asObject(option);
              const name = asString(parsed?.name);
              // The storefront's cart keeps each option as { name, label }.
              const value = asString(parsed?.value) ?? asString(parsed?.label);
              return name && value ? [{ name, value }] : [];
            })
          : undefined;
        const properties = Array.isArray(candidate.properties)
          ? candidate.properties.flatMap((property) => {
              const parsed = asObject(property);
              return typeof parsed?.key === "string" && typeof parsed.value === "string" ? [{ key: parsed.key, value: parsed.value }] : [];
            })
          : [];

        return [{
          ...candidate,
          id: candidate.id,
          variantId: asString(candidate.variantId) ?? undefined,
          name: candidate.name,
          quantity: candidate.quantity,
          price: candidate.price,
          options,
          variantLabel: options?.length ? options.map((option) => option.value).join(" / ") : null,
          properties,
        }];
      })
    : [];
}

function parseCartShape(data: Record<string, unknown>): ParsedAbandonedCheckoutDisplay {
  const cart = asObject(data.cart);
  const items = parseCartItems(cart?.items);
  const total = asNumber(cart?.totalAmount) ?? 0;
  const customerInfo: AbandonedCheckoutCustomerInfo = {
    name: asString(data.customerName),
    phone: asValidPhone(data.customerPhone),
    address: asString(data.shippingAddress),
    notes: asString(data.notes),
    email: asString(data.customerEmail),
    location: readableLocation(data),
  };
  const hasCustomerInfo = Object.values(customerInfo).some(Boolean);

  return {
    kind: "cart",
    stage: hasCustomerInfo
      ? "infoCaptured"
      : items.length > 0
        ? "cartStarted"
        : "sessionCreated",
    variant: hasCustomerInfo ? "default" : items.length > 0 ? "secondary" : "outline",
    items,
    customerInfo,
    total,
    currencyCode: asString(data.currency),
    orderId: null,
    paymentMethod: null,
    paymentStatus: null,
    paidAmount: null,
    balanceDue: null,
  };
}

function isHostedPaymentMethod(value: string | null): boolean {
  return Boolean(value) && value !== "cod";
}

function parseArchivedHostedOrder(data: Record<string, unknown>): ParsedAbandonedCheckoutDisplay | null {
  const orderId = asString(data.id);
  const paymentMethod = asString(data.paymentMethod);
  const paymentStatus = asString(data.paymentStatus);

  if (
    !orderId ||
    !isHostedPaymentMethod(paymentMethod) ||
    (paymentStatus !== "unpaid" && paymentStatus !== "failed")
  ) {
    return null;
  }

  // The archived order row: its amounts are minor units of its own currency.
  const places = asNumber(data.currencyDecimalPlaces);
  const orderAmount = (key: string) => {
    const minor = asNumber(data[key]);
    return minor === null || places === null ? null : fromMinor(minor, places);
  };
  const customerInfo: AbandonedCheckoutCustomerInfo = {
    name: asString(data.customerName),
    phone: asValidPhone(data.customerPhone),
    address: asString(data.shippingAddress),
    notes: asString(data.notes),
    email: asString(data.customerEmail),
    location: readableLocation(data),
  };

  return {
    kind: "stale_hosted_payment_order",
    stage: "paymentNotFinished",
    variant: "outline",
    items: [],
    customerInfo,
    total: orderAmount("totalAmountMinor") ?? 0,
    currencyCode: asString(data.currencyCode),
    orderId,
    paymentMethod,
    paymentStatus,
    paidAmount: orderAmount("paidAmountMinor"),
    balanceDue: orderAmount("balanceDueMinor"),
  };
}

export function parseAbandonedCheckoutDisplay(
  checkout: AbandonedCheckoutDisplayRecord,
): ParsedAbandonedCheckoutDisplay {
  try {
    const data = asObject(JSON.parse(checkout.checkoutData));
    if (!data) throw new Error("Checkout data is not an object");
    const storedPhone = asValidPhone(checkout.customerPhone);

    const archivedOrder = parseArchivedHostedOrder(data);
    if (archivedOrder) {
      return {
        ...archivedOrder,
        customerInfo: {
          ...archivedOrder.customerInfo,
          phone: storedPhone ?? archivedOrder.customerInfo.phone ?? null,
        },
      };
    }

    const cartDisplay = parseCartShape(data);
    const phone = storedPhone ?? cartDisplay.customerInfo.phone ?? null;
    return {
      ...cartDisplay,
      customerInfo: {
        ...cartDisplay.customerInfo,
        phone,
      },
      variant:
        phone || Object.values(cartDisplay.customerInfo).some(Boolean)
          ? "default"
          : cartDisplay.variant,
      stage:
        phone || Object.values(cartDisplay.customerInfo).some(Boolean)
          ? "infoCaptured"
          : cartDisplay.stage,
    };
  } catch {
    return {
      kind: "unknown",
      stage: "unreadable",
      variant: "outline",
      items: [],
      customerInfo: {
        phone: asValidPhone(checkout.customerPhone),
      },
      total: 0,
      currencyCode: null,
      orderId: null,
      paymentMethod: null,
      paymentStatus: null,
      paidAmount: null,
      balanceDue: null,
    };
  }
}
