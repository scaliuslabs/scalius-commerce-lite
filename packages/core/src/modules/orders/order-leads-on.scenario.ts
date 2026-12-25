// Test-only: the sentence every walk over orders can ask after each step, of
// the actions the store itself offers (the facts the dashboard draws its
// buttons from), never of a list of the walk's own:
//
//   A closed order has nothing outside the shop that nobody is asked about,
//   and nothing due; and in every state at least one press of staff leads on.
import { eq, sql } from "drizzle-orm";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { orderItems, orderReturns, orders } from "@scalius/database/schema";
import type { OrderAdminActions } from "@scalius/shared/order-admin-actions";
import { unitsOutSql } from "../order-kernel";
import { getOrderDetails } from "./admin/detail";

const CLOSED: ReadonlySet<string> = new Set(["cancelled", "returned", "refunded"]);
/** A return is recorded of what a buyer has (`createOrderReturn`), also once the money is back. */
const TAKES_A_RETURN: ReadonlySet<string> = new Set(["delivered", "completed", "refunded"]);

/** The names of the actions listed as available. */
function available({ moves, cod, next: _next, ...actions }: OrderAdminActions): string[] {
  return [
    ...moves.filter((move) => move.available).map((move) => `status ${move.status}`),
    ...Object.entries({ ...actions, "cash instead": cod.start, "cash collected": cod.collect, "cash failed": cod.fail }).filter(([, state]) => state.available).map(([name]) => name),
  ];
}

/** `beside`: what the page offers for the order apart from its own actions. `why` heads a failure: the steps so far. */
export async function expectOrderLeadsOn(db: Database, orderId: string, { why, beside = [] }: { why: string; beside?: readonly string[] }): Promise<void> {
  const order = (await getOrderDetails(db, orderId))!;
  const facts = (await db.select({
    outside: sql<number>`(SELECT coalesce(sum(${unitsOutSql()}), 0) FROM ${orderItems} WHERE ${orderItems.orderId} = ${orderId})`.mapWith(Number),
    openReturns: sql<number>`(SELECT count(*) FROM ${orderReturns} WHERE ${orderReturns.orderId} = ${orderId} AND ${orderReturns.status} IN ('requested', 'approved', 'receiving'))`.mapWith(Number),
  }).from(orders).where(eq(orders.id, orderId)).get())!;
  const { outside } = facts;
  const offered = [...available(order.actions), ...beside, ...(outside > 0 && TAKES_A_RETURN.has(order.status) ? ["record a return"] : []), ...(facts.openReturns > 0 ? ["receive the open return"] : [])];
  const at = `${why} -> ${JSON.stringify({ status: order.status, payment: order.paymentStatus, due: order.balanceDue, outside, offered })}`;
  if (!CLOSED.has(order.status)) return expect(offered, `nothing leads on: ${at}`).not.toEqual([]);
  expect(offered, `cash is asked of a closed order: ${at}`).not.toContain("cash collected");
  if (outside > 0) expect(offered, `nobody is asked about what is outside: ${at}`).not.toEqual([]);
}
