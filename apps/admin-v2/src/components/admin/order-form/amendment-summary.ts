import { translate } from "~/i18n";
import { addressCountry } from "@scalius/shared/place-fields";
import { orderFormMessages, type OrderFormMessageKey } from "~/i18n/order-form";
import type { OrderItem } from "./types";

interface OrderSide {
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string | null;
  shippingCountryCode?: string;
  shippingAddress?: string;
  shippingAddressLine2?: string | null;
  shippingDependentLocality?: string | null;
  shippingLocality?: string | null;
  shippingAdminArea?: string | null;
  shippingPostalCode?: string | null;
  city?: string;
  zone?: string;
  area?: string | null;
  notes?: string | null;
  discountAmount?: number | null;
  shippingCharge?: number;
  items?: OrderItem[];
}

const lineKey = (item: OrderItem) => `${item.productId}:${item.variantId ?? ""}`;
const same = (a: unknown, b: unknown) => (a ?? "") === (b ?? "");

/**
 * What an amendment changes, in short plain lines for the review dialog:
 * added/removed quantities per product, delivery charge, discount, and whether
 * the customer, address or notes changed.
 */
export function describeAmendment(
  before: OrderSide,
  after: OrderSide,
  nameOf: (item: OrderItem) => string,
  money: (amount: number) => string,
  /** What delivery to the new address costs, when it belongs to another method. */
  deliveryThere: number | null = null,
): string[] {
  const t = (key: OrderFormMessageKey, vars?: Record<string, string | number>) =>
    translate(orderFormMessages, key, vars);
  const quantities = new Map<string, { item: OrderItem; delta: number }>();
  for (const [items, sign] of [[before.items ?? [], -1], [after.items ?? [], 1]] as const) {
    for (const item of items) {
      const entry = quantities.get(lineKey(item)) ?? { item, delta: 0 };
      entry.delta += sign * item.quantity;
      if (sign === 1) entry.item = item;
      quantities.set(lineKey(item), entry);
    }
  }
  const changes: string[] = [];
  for (const { item, delta } of quantities.values()) {
    if (delta > 0) changes.push(t("changeAdded", { quantity: delta, name: nameOf(item) }));
    if (delta < 0) changes.push(t("changeRemoved", { quantity: -delta, name: nameOf(item) }));
  }
  const shippingBefore = before.shippingCharge ?? 0;
  const shippingAfter = after.shippingCharge ?? 0;
  if (shippingBefore !== shippingAfter) {
    changes.push(t("changeDelivery", { before: money(shippingBefore), after: money(shippingAfter) }));
  } else if (deliveryThere !== null && deliveryThere !== shippingAfter) {
    changes.push(t("deliveryKept", { kept: money(shippingAfter), there: money(deliveryThere) }));
  }
  const discountBefore = before.discountAmount ?? 0;
  const discountAfter = after.discountAmount ?? 0;
  if (discountBefore !== discountAfter) {
    changes.push(t("changeDiscount", { before: money(discountBefore), after: money(discountAfter) }));
  }
  if (!same(before.customerName, after.customerName)
    || !same(before.customerPhone, after.customerPhone)
    || !same(before.customerEmail, after.customerEmail)) {
    changes.push(t("changeCustomer"));
  }
  const country = (side: OrderSide) => addressCountry(side.shippingCountryCode);
  if (country(before) !== country(after)
    || !same(before.shippingAddress, after.shippingAddress)
    || !same(before.shippingAddressLine2, after.shippingAddressLine2)
    || !same(before.shippingDependentLocality, after.shippingDependentLocality)
    || !same(before.shippingLocality, after.shippingLocality)
    || !same(before.shippingAdminArea, after.shippingAdminArea)
    || !same(before.shippingPostalCode, after.shippingPostalCode)
    || !same(before.city, after.city)
    || !same(before.zone, after.zone)
    || !same(before.area, after.area)) {
    changes.push(t("changeAddress"));
  }
  if (!same(before.notes, after.notes)) changes.push(t("changeNotes"));
  return changes;
}
