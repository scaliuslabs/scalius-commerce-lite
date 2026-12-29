import type { Database } from "@scalius/database/client";
import { orderDiscountAllocations, promotionEffects } from "@scalius/database/schema";
import { asc, eq, sql } from "drizzle-orm";
import { allocationNowSql, type OrderAppFactRow, resolveOrderAppFacts, selectOrderAppFactRows } from "../order-kernel";

/** What an applied discount did, for how an order summary shows it. */
export type OrderDiscountKind = "buy_x_get_y" | "product" | "order" | "shipping";

const KIND_BY_RANK: readonly OrderDiscountKind[] = ["buy_x_get_y", "product", "order", "shipping"];

/**
 * One line per discount an order used, from its immutable allocation facts, at what each comes to now
 * (`allocationNowSql`: units an edit took off took their share); one that is all gone has no line.
 * Receipts, order emails and order pages list `amountMinor` (off the items)
 * as a discount line and show `shippingAmountMinor` (off delivery) on the
 * delivery line: "Free" with the fee struck through, never a discount line.
 * `kind` is the discount's main effect (a product discount that also gives
 * free delivery is "product", with its delivery part in `shippingAmountMinor`).
 * An app's discount (`app_discount` order facts) has no promotion: `appId`
 * and `appName` name the app, and it follows the store's discounts.
 */
export interface OrderDiscountLine {
    /** Null for an app's discount. */
    promotionId: string | null;
    /** The app that gave the discount; null for the store's own. */
    appId: string | null;
    appName: string | null;
    title: string;
    code: string | null;
    method: "automatic" | "code";
    kind: OrderDiscountKind;
    amountMinor: number;
    shippingAmountMinor: number;
}

/** The two reads of an order's discount lines, for a batch of the caller's own (`resolveOrderDiscountLines`). */
export function orderDiscountLineStatements(db: Database, orderId: string) {
    const target = orderDiscountAllocations.target;
    const amount = allocationNowSql();
    // Lower wins within one discount: Buy X get Y, then product, order, delivery.
    const kindRank = sql<number>`MIN(CASE
        WHEN ${target} = 'shipping' THEN 3
        WHEN json_extract(${promotionEffects.config}, '$.buy') IS NOT NULL THEN 0
        WHEN ${target} = 'order' THEN 2
        ELSE 1 END)`;
    const promotionQuery = db
        .select({
            promotionId: orderDiscountAllocations.promotionId,
            title: orderDiscountAllocations.promotionName,
            code: orderDiscountAllocations.promotionCode,
            method: orderDiscountAllocations.method,
            kindRank,
            amountMinor: sql<number>`COALESCE(SUM(CASE WHEN ${target} = 'shipping' THEN 0 ELSE ${amount} END), 0)`,
            shippingAmountMinor: sql<number>`COALESCE(SUM(CASE WHEN ${target} = 'shipping' THEN ${amount} ELSE 0 END), 0)`,
        })
        .from(orderDiscountAllocations)
        .leftJoin(promotionEffects, eq(promotionEffects.id, orderDiscountAllocations.effectId))
        .where(eq(orderDiscountAllocations.orderId, orderId))
        .groupBy(
            orderDiscountAllocations.promotionId,
            orderDiscountAllocations.promotionName,
            orderDiscountAllocations.promotionCode,
            orderDiscountAllocations.method,
        )
        .orderBy(asc(kindRank), asc(orderDiscountAllocations.promotionName));
    // The promotion allocations, then the app discount facts.
    return [promotionQuery, selectOrderAppFactRows(db, [orderId], ["app_discount"])] as const;
}

type DiscountLineStatements = ReturnType<typeof orderDiscountLineStatements>;

export async function listOrderDiscountLines(db: Database, orderId: string): Promise<OrderDiscountLine[]> {
    return resolveOrderDiscountLines(await db.batch(orderDiscountLineStatements(db, orderId)));
}

export function resolveOrderDiscountLines(
    [rows, appRows]: readonly [Awaited<DiscountLineStatements[0]>, Awaited<DiscountLineStatements[1]>],
): OrderDiscountLine[] {
    const promotionLines: OrderDiscountLine[] = rows.map(({ kindRank: rank, ...row }) => ({
        ...row,
        appId: null,
        appName: null,
        kind: KIND_BY_RANK[Number(rank)] ?? "product",
        amountMinor: Number(row.amountMinor),
        shippingAmountMinor: Number(row.shippingAmountMinor),
    })).filter((line) => line.amountMinor + line.shippingAmountMinor > 0);
    const appLines: OrderDiscountLine[] = resolveOrderAppFacts(appRows as OrderAppFactRow[]).discounts.map((fact) => ({
        promotionId: null,
        appId: fact.pluginId,
        appName: fact.appName,
        title: fact.title,
        code: fact.code,
        method: fact.code ? "code" : "automatic",
        kind: fact.target === "shipping" ? "shipping" : fact.target === "order" ? "order" : "product",
        amountMinor: fact.amountMinor,
        shippingAmountMinor: fact.shippingAmountMinor,
    }));
    return [...promotionLines, ...appLines];
}
