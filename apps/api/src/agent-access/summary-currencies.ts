// The ISO currency of every amount an approval summary shows: the store's,
// and for a change in an order's or a market's currency (a refund, a payment,
// a price-list price) the code of that order or price list's market, and for
// a buyer checkout the currency its cart is priced in, read when the summary
// is written so the owner never reads "order currency".
import { eq } from "drizzle-orm";
import { getDb } from "@scalius/database/client";
import { agentStorefrontContexts, markets, orders, priceLists } from "@scalius/database/schema";
import { setAsideHeldSql } from "@scalius/core/modules/payments";
import type { ConfirmStep } from "./mcp/confirm";
import type { SummaryCurrencies } from "./mcp/confirm-summary";

function idFor(step: ConfirmStep, segment: RegExp): string | null {
  const parts = step.operation.pathTemplate.split("/").filter(Boolean);
  for (let index = 1; index < parts.length; index += 1) {
    const name = /^\{([^}]+)\}$/.exec(parts[index]!)?.[1];
    if (name && segment.test(parts[index - 1]!)) {
      const value = step.input.path?.[name];
      if (typeof value === "string" || typeof value === "number") return String(value);
    }
  }
  return null;
}

export async function summaryCurrencies(env: Env, steps: readonly ConfirmStep[]): Promise<SummaryCurrencies> {
  const db = getDb(env);
  let store: string | undefined;
  try {
    const { readStoreCurrency } = await import("@scalius/core/modules/markets");
    store = (await readStoreCurrency(db)).code;
  } catch {
    store = undefined;
  }
  const byOperation: Record<string, string> = {};
  const paidMinor: Record<string, number> = {};
  const balanceMinor: Record<string, number> = {};
  for (const step of steps) {
    try {
      const body = step.input.body as { orderId?: unknown } | undefined;
      const orderId = idFor(step, /^orders$/) ?? (typeof body?.orderId === "string" ? body.orderId : null);
      if (orderId) {
        // What a refund could give back: paid, and money that came late and is no part of it.
        const order = await db.select({
          code: orders.currencyCode, paidMinor: orders.paidAmountMinor, balanceMinor: orders.balanceDueMinor, setAsideMinor: setAsideHeldSql(orderId),
        }).from(orders).where(eq(orders.id, orderId)).get();
        if (order?.code) byOperation[step.operation.operationId] = order.code;
        if (order) {
          paidMinor[step.operation.operationId] = order.paidMinor + order.setAsideMinor;
          balanceMinor[step.operation.operationId] = order.balanceMinor;
        }
        continue;
      }
      // A buyer checkout: the order it places takes its cart's currency (its market's).
      const contextId = idFor(step, /^agent-contexts$/);
      if (contextId) {
        const context = await db.select({ grantId: agentStorefrontContexts.grantId }).from(agentStorefrontContexts)
          .where(eq(agentStorefrontContexts.id, contextId)).get();
        if (context?.grantId) {
          const { getAgentStorefrontCartCurrency } = await import("@scalius/core/modules/agent-storefront");
          byOperation[step.operation.operationId] = await getAgentStorefrontCartCurrency(db, context.grantId, contextId);
        }
        continue;
      }
      const listId = idFor(step, /^price-lists$|^price_lists$/);
      if (listId) {
        const list = await db.select({ code: markets.currencyCode }).from(priceLists)
          .innerJoin(markets, eq(markets.id, priceLists.marketId)).where(eq(priceLists.id, listId)).get();
        if (list) byOperation[step.operation.operationId] = list.code ?? store ?? "";
      }
    } catch {
      // An unread currency shows as unknown, never as a guess.
    }
  }
  return { ...(store ? { store } : {}), byOperation, paidMinor, balanceMinor };
}
