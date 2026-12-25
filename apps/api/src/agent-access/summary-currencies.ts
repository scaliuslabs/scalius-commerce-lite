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
import type { StepMoney, SummaryCurrencies } from "./mcp/confirm-summary";
import { orderDueMinor } from "@scalius/shared/order-due";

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
  const byStep = new Map<ConfirmStep, StepMoney>();
  for (const step of steps) {
    try {
      const body = step.input.body as { orderId?: unknown } | undefined;
      const orderId = idFor(step, /^orders$/) ?? (typeof body?.orderId === "string" ? body.orderId : null);
      if (orderId) {
        // What a refund could give back: paid, and money that came late and is no part of it.
        const order = await db.select({
          code: orders.currencyCode, paidMinor: orders.paidAmountMinor, balanceDueMinor: orders.balanceDueMinor, status: orders.status, paymentStatus: orders.paymentStatus, setAsideMinor: setAsideHeldSql(orderId),
        }).from(orders).where(eq(orders.id, orderId)).get();
        if (order) byStep.set(step, { currency: order.code, paidMinor: order.paidMinor + order.setAsideMinor, balanceMinor: orderDueMinor(order) });
        continue;
      }
      // A buyer checkout: the order it places takes its cart's currency (its market's).
      const contextId = idFor(step, /^agent-contexts$/);
      if (contextId) {
        const context = await db.select({ grantId: agentStorefrontContexts.grantId }).from(agentStorefrontContexts)
          .where(eq(agentStorefrontContexts.id, contextId)).get();
        if (context?.grantId) {
          const { getAgentStorefrontCartCurrency } = await import("@scalius/core/modules/agent-storefront");
          byStep.set(step, { currency: await getAgentStorefrontCartCurrency(db, context.grantId, contextId) });
        }
        continue;
      }
      const listId = idFor(step, /^price-lists$|^price_lists$/);
      if (listId) {
        const list = await db.select({ code: markets.currencyCode }).from(priceLists)
          .innerJoin(markets, eq(markets.id, priceLists.marketId)).where(eq(priceLists.id, listId)).get();
        if (list) byStep.set(step, { currency: list.code ?? store ?? null });
      }
    } catch {
      // An unread currency shows as unknown, never as a guess.
    }
  }
  return { ...(store ? { store } : {}), byStep };
}
