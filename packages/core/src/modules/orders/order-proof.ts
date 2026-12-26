// Who may act on an order after the purchase, for an app's route that asks for it
// (`routes.public[].needs: "order"`, apps/api/src/plugins/routes.ts): the browser that
// holds the order's receipt (it placed the order, or opened it on Track your order with a
// code), or the account the order is saved to. A payment link proves nothing: its holder
// may be paying for somebody else. One answer for every miss: it tells nobody whether the
// order is there.
import type { Database } from "@scalius/database/client";
import { customers, orders } from "@scalius/database/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import { validateOrderReceiptProof } from "../order-kernel";
import { customerAccountOrderVisibilityCondition } from "./account-orders";

const ORDER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The order's id when this buyer proves it, else null. An erased person's order is nobody's to act on. */
export async function proveBuyerOrder(
  db: Database,
  input: { orderId: string | null | undefined; receiptToken?: string | null; customerId?: string | null; nowSeconds?: number },
): Promise<string | null> {
  const { orderId, customerId } = input;
  if (!orderId || !ORDER_ID.test(orderId)) return null;
  const receipt = await validateOrderReceiptProof(db, { orderId, token: input.receiptToken ?? undefined, nowSeconds: input.nowSeconds });
  if (!receipt && !customerId) return null;
  const order = await db.select({ id: orders.id }).from(orders).where(and(
    eq(orders.id, orderId),
    isNull(orders.deletedAt),
    receipt ? undefined : customerAccountOrderVisibilityCondition(customerId!),
    sql`NOT EXISTS (SELECT 1 FROM ${customers} AS erased WHERE erased.id IN (${orders.customerId}, ${orders.accountOwnerCustomerId}) AND erased.erased_at IS NOT NULL)`,
  )).get();
  return order?.id ?? null;
}
