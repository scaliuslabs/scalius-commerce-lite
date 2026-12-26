// What customs asks about a parcel that leaves the country of the place it is
// sent from: only for a courier that declares `customs`, read from the order's
// lines as they are (nothing of it is frozen on them) before the booking is
// written. A parcel at home, or a courier that declares nothing, reads nothing
// here.
import { eq, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { DEFAULT_SHIPPING_PROFILE_ID, inventoryLocations, orderCharges, orderItems, products, productVariants, shippingProfiles, type Order } from "@scalius/database/schema";
import { missingCustomsFacts } from "@scalius/shared/bulk-order-refusals";
import { shareOfUnits } from "@scalius/shared/money-allocation";
import type { CourierCustoms, CourierCustomsRequirement } from "@scalius/shared/plugins/providers";
import { buyerLineNames } from "../order-kernel/buyer-lines";
import { unitsLeftSql } from "../order-kernel/units-left";
import { shippingWeightGrams } from "./profile-pricing";

/** The place a parcel leaves from. */
export type ParcelOrigin = CourierCustoms["origin"];

/** That place as JSON, read with the parcel: the order's location, else the store's default. */
export function parcelOriginSql(fulfillmentLocationId: string | null): SQL<string | null> {
  const place = fulfillmentLocationId ? sql`place.id = ${fulfillmentLocationId}` : sql`place.is_default = 1`;
  return sql<string | null>`(SELECT json_object('locationId', place.id, 'country', place.country_code, 'postalCode', place.postal_code) FROM ${inventoryLocations} AS place WHERE ${place})`;
}

const FACT_WORDS: Record<CourierCustomsRequirement["required"][number], string> = {
  code: "customs (HS) code",
  originCountry: "country of origin",
  description: "description in English",
  weightGrams: "weight",
};

/**
 * The parcel's customs facts, or why its courier cannot book it: a fact it may
 * not do without is missing on some of its SKUs, which the refusal names.
 */
export async function readParcelCustoms(
  db: Database,
  courier: { label: string; customs: CourierCustomsRequirement },
  order: Pick<Order, "id" | "shippingAmountMinor" | "discountAmountMinor" | "taxAmountMinor" | "pricesIncludeTax">,
  origin: ParcelOrigin,
): Promise<{ customs: CourierCustoms } | { refusal: string }> {
  const items = await db
    .select({
      id: orderItems.id,
      fulfillmentType: orderItems.fulfillmentType,
      quantity: orderItems.quantity,
      left: unitsLeftSql(),
      sku: sql<string | null>`coalesce(${orderItems.sku}, ${productVariants.sku})`,
      productName: buyerLineNames().productName,
      variantLabel: buyerLineNames().variantLabel,
      subtotalMinor: orderItems.lineSubtotalMinor,
      discountMinor: orderItems.discountAmountMinor,
      taxMinor: orderItems.taxAmountMinor,
      weight: productVariants.weight,
      defaultWeight: sql<number | null>`coalesce(${shippingProfiles.defaultWeightGrams}, (SELECT store.default_weight_grams FROM ${shippingProfiles} AS store WHERE store.id = ${DEFAULT_SHIPPING_PROFILE_ID}))`,
      code: productVariants.customsCode,
      originCountry: productVariants.originCountry,
      description: productVariants.customsDescription,
      chargesTax: sql<number>`(SELECT coalesce(sum(charge.tax_minor), 0) FROM ${orderCharges} AS charge WHERE charge.order_id = ${order.id})`.mapWith(Number),
    })
    .from(orderItems)
    .leftJoin(products, eq(products.id, orderItems.productId))
    .leftJoin(productVariants, eq(productVariants.id, orderItems.variantId))
    .leftJoin(shippingProfiles, eq(shippingProfiles.id, products.shippingProfileId))
    .where(eq(orderItems.orderId, order.id));

  const net = (gross: number, discount: number, tax: number) => Math.max(0, gross - discount - (order.pricesIncludeTax ? tax : 0));
  const lines = items.filter((item) => item.fulfillmentType === "ship" && item.left > 0).map((item) => ({
    orderItemId: item.id,
    sku: item.sku,
    title: [item.productName || "Product", item.variantLabel].filter(Boolean).join(" - "),
    description: item.description,
    code: item.code,
    originCountry: item.originCountry,
    quantity: item.left,
    weightGrams: shippingWeightGrams(item.weight, item.defaultWeight) || null,
    // The units left are the line's last ones: those before them had their part of its price.
    valueMinor: shareOfUnits(net(item.subtotalMinor, item.discountMinor, item.taxMinor), item.quantity, item.quantity - item.left, item.left),
  }));

  const lacking = lines.filter((line) => courier.customs.required.some((fact) => line[fact] === null));
  if (lacking.length > 0) {
    const facts = courier.customs.required.filter((fact) => lacking.some((line) => line[fact] === null));
    return { refusal: missingCustomsFacts(courier.label, facts.map((fact) => FACT_WORDS[fact]), [...new Set(lacking.map((line) => line.sku ?? line.title))]) };
  }

  // The order keeps its discount and tax as totals; what is not on a line or on an app's charge is the delivery's.
  const rest = (total: number, onLines: number[]) => Math.max(0, total - onLines.reduce((sum, amount) => sum + amount, 0));
  return {
    customs: {
      origin,
      lines,
      shippingMinor: net(
        order.shippingAmountMinor,
        rest(order.discountAmountMinor, items.map((item) => item.discountMinor)),
        rest(order.taxAmountMinor, [...items.map((item) => item.taxMinor), items[0]?.chargesTax ?? 0]),
      ),
    },
  };
}
