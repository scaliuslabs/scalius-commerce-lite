import { fromMinor } from "@scalius/shared/money";
import { addressCountry } from "@scalius/shared/place-fields";
import type { postApiV1AdminResourcesOrdersByIdEditsQuote, putApiV1AdminOrdersByIdDetails } from "@scalius/api-client/sdk";
import type { ApiBody, ApiResult } from "@/lib/api";
import type { ManualOrderQuotePayload } from "@/lib/api-query-options/orders";
import type { DeliveryChange } from "./DeliveryChargeChoice";
import type { OrderFormValues, OrderItem } from "./types";

type EditBody = ApiBody<typeof postApiV1AdminResourcesOrdersByIdEditsQuote>;
/** What an edit of a placed order's items changes (`orders.update_items`), without the revision it is of. */
export type OrderItemsChange = Omit<EditBody, "expectedRevision">;
/** What it changes of its contact and address, which the order's details edit saves. */
export type OrderDetailsChange = Omit<ApiBody<typeof putApiV1AdminOrdersByIdDetails>, "expectedVersion">;

interface EditedSide {
  items: ReadonlyArray<Pick<OrderItem, "orderItemId" | "productId" | "variantId" | "quantity" | "properties">>;
  shippingMinor: number;
  /** The store's own discount, codes and apps' apart. */
  discountMinor: number | null;
  shippingMethodId?: string | null;
  notes?: string | null;
}

/** The difference between the saved order and the form, as the API takes it; null when they are the same. */
export function orderItemsChange(saved: EditedSide, next: EditedSide): OrderItemsChange | null {
  const kept = new Map(next.items.flatMap((item) => item.orderItemId ? [[item.orderItemId, item.quantity] as const] : []));
  const lines = saved.items.flatMap((item) => {
    const quantity = item.orderItemId ? kept.get(item.orderItemId) ?? 0 : item.quantity;
    return item.orderItemId && quantity !== item.quantity ? [{ orderItemId: item.orderItemId, quantity }] : [];
  });
  const add = next.items.flatMap((item) => item.orderItemId || !item.variantId ? [] : [{
    productId: item.productId, variantId: item.variantId, quantity: item.quantity, ...(item.properties?.length ? { properties: item.properties } : {}),
  }]);
  const method = (next.shippingMethodId ?? null) === (saved.shippingMethodId ?? null) ? undefined : next.shippingMethodId ?? null;
  const change = {
    ...(lines.length > 0 ? { lines } : {}),
    ...(add.length > 0 ? { add } : {}),
    ...((next.discountMinor ?? 0) === (saved.discountMinor ?? 0) ? {} : { staffDiscountMinor: next.discountMinor ?? 0 }),
    ...(next.shippingMinor === saved.shippingMinor && method === undefined ? {} : { delivery: { amountMinor: next.shippingMinor, ...(method === undefined ? {} : { shippingMethodId: method }) } }),
    ...((next.notes || null) === (saved.notes || null) ? {} : { note: next.notes || null }),
  };
  return Object.keys(change).length > 0 ? change : null;
}

const ADDRESS_FIELDS = [
  "shippingAddress", "shippingAddressLine2", "shippingDependentLocality", "shippingLocality", "shippingAdminArea", "shippingPostalCode",
  "shippingCompany", "city", "zone", "area",
] as const;
type Address = Partial<Pick<OrderFormValues, "shippingCountryCode" | (typeof ADDRESS_FIELDS)[number]>>;

/** Whether the order goes to another address than the saved one. */
export const addressMoved = (saved: Address, next: Address) => addressCountry(saved.shippingCountryCode) !== addressCountry(next.shippingCountryCode)
  || ADDRESS_FIELDS.some((field) => (saved[field] || null) !== (next[field] || null));

/** Whether the contact or the address changed: the order's details edit saves those. */
export const detailsMoved = (saved: Partial<OrderFormValues>, next: OrderFormValues) => addressMoved(saved, next)
  || (["customerName", "customerPhone", "customerEmail"] as const).some((field) => (saved[field] || null) !== (next[field] || null))
  || (saved.skipAddressValidation ?? false) !== (next.skipAddressValidation ?? false);

/** An edit's preview as the summary and the item rows read a quote, with what delivery to a new address costs. */
export type OrderEditQuote = ManualOrderQuotePayload & { balanceDueMinor: number; deliveryChange: DeliveryChange | null };

export function quoteOfEdit(preview: ApiResult<typeof postApiV1AdminResourcesOrdersByIdEditsQuote>, items: EditedSide["items"], deliveryChange: DeliveryChange | null): OrderEditQuote {
  const { money } = preview;
  const added = items.flatMap((item, index) => item.orderItemId ? [] : [index]);
  return {
    currencyCode: preview.currencyCode, decimalPlaces: preview.decimalPlaces, pricesIncludeTax: preview.pricesIncludeTax,
    taxLabel: preview.taxLabel ?? "", taxEnabled: money.tax.afterMinor > 0, settingsVersion: 0,
    subtotalMinor: money.subtotal.afterMinor, shippingMinor: money.delivery.afterMinor, discountMinor: money.discount.afterMinor,
    taxMinor: money.tax.afterMinor, totalMinor: money.total.afterMinor, balanceDueMinor: money.due.afterMinor,
    lines: preview.lines.flatMap((line) => {
      const index = line.addIndex !== null ? added[line.addIndex] : items.findIndex((item) => item.orderItemId === (line.orderItemId ?? line.moreOfOrderItemId));
      return line.quantity.after === 0 || index === undefined || index < 0 || !line.variantId ? [] : [{
        index, productId: line.productId, variantId: line.variantId, quantity: line.quantity.after, unitPriceMinor: line.unitPriceMinor, lineSubtotalMinor: line.unitPriceMinor * line.quantity.after,
      }];
    }),
    // Codes and apps' discounts are rows of their own beside the discount staff type.
    appDiscounts: preview.discounts.filter((discount) => discount.source !== "staff" && discount.items.afterMinor + discount.delivery.afterMinor > 0).map((discount) => ({
      appId: discount.appId ?? "", appName: discount.title ?? discount.code ?? "", title: discount.title ?? discount.code ?? "",
      amountMinor: discount.items.afterMinor, shippingMinor: discount.delivery.afterMinor,
    })),
    charges: preview.charges.map((charge) => ({ ...charge, taxMinor: 0 })),
    deliveryChange,
  };
}

/** The refused rows of an edit, by their place in the form: the API counts the items it adds. */
export const inFormRows = <Issue extends { index: number | null }>(issues: Issue[] | null, items: EditedSide["items"]): Issue[] | null => {
  const added = items.flatMap((item, index) => item.orderItemId ? [] : [index]);
  return issues?.map((issue) => issue.index === null ? issue : { ...issue, index: added[issue.index] ?? items.length }) ?? null;
};

export const dueAfter = (quote: OrderEditQuote) => fromMinor(quote.balanceDueMinor, quote.decimalPlaces);
