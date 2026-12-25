import { and, asc, count, eq, inArray, sql, type SQL } from "drizzle-orm";
import { D1_ID_CHUNK_SIZE, type Database } from "@scalius/database/client";
import { giftCards, giftCardTransactions, orderPayments } from "@scalius/database/schema";
import type { LineExtrasInput } from "../../utils/line-extras";
import type { LineGiftCardExtra } from "./browser";
import { maskGiftCardContact } from "./mask";

/**
 * Gift cards each order line issued, keyed by order item id (`extras.giftCards`).
 * Never a code: last 4, value and the masked delivery contact only, plus (staff
 * only) the balance and whether the card is disabled. The caller has already
 * proven access to the order.
 */
export async function listLineIssuedCards(
    db: Database,
    input: LineExtrasInput,
): Promise<ReadonlyMap<string, readonly LineGiftCardExtra[]>> {
    const byItem = new Map<string, LineGiftCardExtra[]>();
    for (let index = 0; index < input.orderItemIds.length; index += D1_ID_CHUNK_SIZE) {
        const chunk = input.orderItemIds.slice(index, index + D1_ID_CHUNK_SIZE);
        const rows = await db.select({
            id: giftCards.id,
            orderItemId: giftCards.sourceOrderItemId,
            last4: giftCards.codeLast4,
            initialAmountMinor: giftCards.initialAmountMinor,
            currencyCode: giftCards.currencyCode,
            recipientEmail: giftCards.recipientEmail,
            recipientPhone: giftCards.recipientPhone,
            balanceMinor: giftCards.balanceMinor,
            status: giftCards.status,
        })
            .from(giftCards)
            .where(and(
                eq(giftCards.source, "purchase"),
                eq(giftCards.sourceOrderId, input.orderId),
                inArray(giftCards.sourceOrderItemId, chunk),
            ))
            .orderBy(asc(giftCards.sourceOrderItemId), asc(giftCards.sourceUnitIndex))
            .all();
        for (const row of rows) {
            if (!row.orderItemId) continue;
            const cards = byItem.get(row.orderItemId) ?? [];
            cards.push({
                giftCardId: row.id,
                last4: row.last4,
                initialAmountMinor: row.initialAmountMinor,
                currencyCode: row.currencyCode,
                sentTo: row.recipientEmail
                    ? maskGiftCardContact("email", row.recipientEmail)
                    : row.recipientPhone
                        ? maskGiftCardContact("phone", row.recipientPhone)
                        : null,
                // Staff see what the card holds now; a buyer's view of a card they gave stays the issued value.
                ...(input.audience === "staff"
                    ? { balanceMinor: row.balanceMinor, disabled: row.status === "disabled" }
                    : {}),
            });
            byItem.set(row.orderItemId, cards);
        }
    }
    return byItem;
}

/** Gift cards saved to the signed-in customer (the account "Gift cards" count). */
export async function countBuyerGiftCards(
    db: Database,
    customerId: string,
): Promise<number> {
    const row = await db.select({ value: count() }).from(giftCards).where(eq(giftCards.customerId, customerId)).get();
    return Number(row?.value ?? 0);
}

/**
 * The gift cards still paying for an order (succeeded tender rows, in commit
 * order): last 4 and amount only, for the receipt and the buyer's order page.
 * Released and refunded tenders are left out. A query: await it, or put it in a batch.
 */
export function listOrderGiftCardTenders(db: Database, orderId: string | SQL) {
    return db.select({ last4: giftCards.codeLast4, amountMinor: orderPayments.amountMinor })
        .from(orderPayments)
        .innerJoin(giftCardTransactions, and(
            eq(giftCardTransactions.id, orderPayments.providerRef),
            eq(giftCardTransactions.kind, "redeem"),
        ))
        .innerJoin(giftCards, eq(giftCards.id, giftCardTransactions.giftCardId))
        .where(and(
            eq(orderPayments.orderId, orderId),
            eq(orderPayments.paymentMethod, "gift_card"),
            eq(orderPayments.status, "succeeded"),
        ))
        .orderBy(asc(orderPayments.createdAt), asc(orderPayments.id));
}

/**
 * The same tenders as one column of a statement that reads `orders` (an order
 * message reads its facts at no extra statement): a JSON array, `[]` without
 * any. Read it with `orderGiftCardTendersFromJson`.
 */
export function orderGiftCardTendersColumn(db: Database) {
    return sql<string>`(SELECT coalesce(json_group_array(json_object('last4', tender.code_last4, 'amountMinor', tender.amount_minor)), '[]')
        FROM ${listOrderGiftCardTenders(db, sql`"orders"."id"`)} AS tender)`;
}

export function orderGiftCardTendersFromJson(value: string): Array<{ last4: string; amountMinor: number }> {
    return JSON.parse(value) as Array<{ last4: string; amountMinor: number }>;
}
