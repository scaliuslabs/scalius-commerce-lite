// What a recorded discount comes to on the order now. Its record never changes
// (`order_discount_allocations`, an app's `app_discount` event): units an order
// edit took off took their share of it with them, each a row of
// `order_discount_reductions`. Every reader of an order's discounts takes the
// record less those, so its rows add up to the order's own discount.
import { asc, eq, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orderDiscountAllocations, orderDiscountReductions, orderEvents } from "@scalius/database/schema";
import { qualifiedColumn } from "../../utils/qualified-column";
import { parseAppDiscountFact } from "./app-facts";

/** A discount allocation's amount now, minor units. Correlated to the outer `order_discount_allocations` row. */
export const allocationNowSql = (): SQL<number> => sql<number>`(${qualifiedColumn(orderDiscountAllocations.discountAmountMinor)} - COALESCE((
    SELECT CAST(SUM(less.amount_minor) AS BIGINT) FROM ${orderDiscountReductions} AS less
    WHERE less.order_id = ${qualifiedColumn(orderDiscountAllocations.orderId)} AND less.source_id = ${qualifiedColumn(orderDiscountAllocations.id)}), 0))`.mapWith(Number);

/** What edits took off an app's discount, as `parseAppDiscountFact` reads it. Correlated to the outer `order_events` row. */
export const appDiscountReductionsSql = (): SQL<string> => sql<string>`(SELECT COALESCE(json_group_array(json_object('orderItemId', less.order_item_id, 'amountMinor', less.amount_minor)), '[]')
    FROM ${orderDiscountReductions} AS less WHERE less.order_id = ${qualifiedColumn(orderEvents.orderId)} AND less.source_id = ${qualifiedColumn(orderEvents.id)})`;

/** One recorded discount's part on one line (or, `orderItemId` null, on the delivery) as it is now. */
export interface DiscountPart {
  sourceId: string;
  /** The promotion, or the app that gave it. */
  from: { promotionId: string } | { appId: string };
  title: string;
  code: string | null;
  /** It gives something for buying something else (Buy X get Y). */
  gift: boolean;
  orderItemId: string | null;
  amountMinor: number;
}

/** Every recorded discount of an order, part by part, as it is now: none that is all gone. Two statements for the caller's own batch. */
export function discountPartStatements(db: Database, orderId: string) {
  return [
    db.select({
      sourceId: orderDiscountAllocations.id,
      promotionId: orderDiscountAllocations.promotionId,
      title: orderDiscountAllocations.promotionName,
      code: orderDiscountAllocations.promotionCode,
      gift: sql<number>`EXISTS (SELECT 1 FROM promotion_effects AS gives WHERE gives.id = ${qualifiedColumn(orderDiscountAllocations.effectId)} AND json_extract(gives.config, '$.buy') IS NOT NULL)`.mapWith(Number),
      orderItemId: orderDiscountAllocations.orderItemId,
      amountMinor: allocationNowSql(),
    }).from(orderDiscountAllocations).where(eq(orderDiscountAllocations.orderId, orderId)).orderBy(asc(orderDiscountAllocations.id)),
    db.select({ id: orderEvents.id, data: orderEvents.data, reductions: appDiscountReductionsSql() }).from(orderEvents)
      .where(sql`${orderEvents.orderId} = ${orderId} AND ${orderEvents.kind} = 'app_discount'`).orderBy(asc(orderEvents.id)),
  ] as const;
}

type PartStatements = ReturnType<typeof discountPartStatements>;

export function discountPartsOf([allocations, facts]: readonly [Awaited<PartStatements[0]>, Awaited<PartStatements[1]>]): DiscountPart[] {
  return [
    ...allocations.map(({ promotionId, gift, ...part }): DiscountPart => ({ ...part, from: { promotionId }, gift: gift === 1 })),
    ...facts.flatMap(({ id, data, reductions }): DiscountPart[] => {
      const fact = parseAppDiscountFact(data, reductions);
      if (!fact) return [];
      const part = { sourceId: id, from: { appId: fact.pluginId }, title: fact.title, code: fact.code, gift: false };
      return [
        ...fact.lines.map((line) => ({ ...part, orderItemId: line.orderItemId, amountMinor: line.amountMinor })),
        { ...part, orderItemId: null, amountMinor: fact.shippingAmountMinor },
      ];
    }),
  ].filter((part) => part.amountMinor > 0);
}
