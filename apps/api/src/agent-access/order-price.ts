// What an order comes to, before anyone is asked to approve it. The request
// names products and quantities, not what they cost: the store's own quote
// says it now, app prices, discounts, delivery and tax included. An order
// staff would place is then held to that total (`expectedTotalMinor`, the
// write's own precondition), a buyer's checkout by the quote it names, so
// what the owner reads is what the order costs or it is not placed.
import { AGENT_COMPONENT_SCHEMAS, AGENT_OPERATIONS_BY_ID } from "../generated/agent-operations.gen";
import type { AgentOperationPolicy } from "../openapi/agent-operation-manifest";
import { approvalInputFields } from "@scalius/shared/agent-approval";
import { dispatchAgentOperation, type AgentOperationResult } from "./dispatch";
import { AgentDispatchError, type AgentOperationInput } from "./dispatch-error";
import { containsStepReference } from "./mcp/references";
import { unwrapRouteBody } from "./mcp/shape";
import { unlabelUntrusted } from "./mcp/untrusted";
import type { AgentPrincipal } from "./types";

/** A buyer's checkout: its body names the quote its order is placed at. */
const CHECKOUT_SUBMIT = "storefront.checkout.submit";
/** Each operation that places an order, with the read that prices exactly it. */
const ORDER_QUOTES: Readonly<Record<string, string>> = {
  [CHECKOUT_SUBMIT]: "storefront.checkout.quote",
  "dashboard.orders.create": "dashboard.orders.quote",
  "dashboard.resources.orders.create": "dashboard.resources.orders.quote",
};

export interface OrderPrice {
  amountMinor: number;
  currency: string;
  /** Each item's unit price now, in the order they were sent; none when apps rewrote the lines. */
  unitPricesMinor?: readonly number[];
}

/** An approved checkout answers for itself (placed already, or refused): its quote's refusal speaks only while nobody approved, or when it is only busy. */
export function approvedOrderAnswers(operation: Pick<AgentOperationPolicy, "operationId">, quoteStatus: number): boolean {
  return operation.operationId === CHECKOUT_SUBMIT && quoteStatus < 500 && quoteStatus !== 429;
}

/** The order's price and the request held to it, the quote's refusal, or null for a change that places no order (or whose quote is not the one it names). */
export async function priceOrder(
  operation: Pick<AgentOperationPolicy, "operationId">,
  input: AgentOperationInput,
  principal: AgentPrincipal,
  env: Env,
  ctx: ExecutionContext,
): Promise<{ price: OrderPrice; input: AgentOperationInput } | { refused: AgentOperationResult } | null> {
  const quote = AGENT_OPERATIONS_BY_ID[ORDER_QUOTES[operation.operationId] ?? ""];
  const body = input.body as Record<string, unknown> | undefined;
  if (!quote || !body || typeof body !== "object" || containsStepReference(input)) return null;
  // The quote takes what an order is priced by, and no more.
  const takes = new Set(approvalInputFields(quote.inputSchema, AGENT_COMPONENT_SCHEMAS).flatMap(({ path }) => path.startsWith("body.") ? [path.split(".")[1]!] : []));
  const result = await dispatchAgentOperation({
    operation: quote, principal, env, ctx,
    input: {
      ...(input.path ? { path: input.path } : {}),
      // An order paid already is quoted as its form quotes it: only cash at the door is rounded to what can be collected.
      body: { ...Object.fromEntries(Object.entries(body).filter(([key]) => takes.has(key))), ...(body.paid ? { paymentMethod: "manual" } : {}) },
    },
  });
  // The refusal is this order's: a cart or an item that cannot be ordered.
  if (!result.ok) return { refused: { ...result, operationId: operation.operationId } };
  const answer = unlabelUntrusted(unwrapRouteBody(result.data)) as Record<string, unknown> | null;
  const priced = (answer?.quote ?? answer) as { quoteFingerprint?: unknown; totalMinor?: unknown; currencyCode?: unknown; currency?: unknown; lines?: Array<{ unitPriceMinor?: unknown }> } | null;
  const [amountMinor, currency] = [priced?.totalMinor, priced?.currencyCode ?? priced?.currency];
  if (typeof amountMinor !== "number" || typeof currency !== "string") return null;
  if (operation.operationId === CHECKOUT_SUBMIT) {
    // Another quote than the one it names: the submit itself says whether that one stands.
    return priced?.quoteFingerprint === body.expectedQuoteFingerprint ? { price: { amountMinor, currency }, input } : null;
  }
  if (typeof body.expectedTotalMinor === "number" && body.expectedTotalMinor !== amountMinor) {
    throw new AgentDispatchError("manual_order_total_changed", `Nothing ran and nobody was asked: this order comes to ${amountMinor} minor units ${currency} now, not expectedTotalMinor ${body.expectedTotalMinor}. Tell the owner, then send it at the new total or leave expectedTotalMinor out.`, 409);
  }
  const units = (priced?.lines ?? []).map((line) => line.unitPriceMinor);
  return {
    price: {
      amountMinor, currency,
      ...(Array.isArray(body.items) && units.length === body.items.length && units.every((unit): unit is number => typeof unit === "number") ? { unitPricesMinor: units } : {}),
    },
    input: { ...input, body: { ...body, expectedTotalMinor: amountMinor } },
  };
}
