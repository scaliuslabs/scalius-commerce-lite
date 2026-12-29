// What apps did to an order, kept as immutable facts in `order_events` (no
// schema of their own): `app_discount` rows are written in the checkout
// commit batch, one per app discount the order carries; `app_risk` rows are
// an app's advisory risk check, written after the order was placed. The
// timeline leaves both out: the order summary shows the discounts, the
// customer card shows the risk checks. Money is integer minor units.
import { nanoid } from "nanoid";
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { chunkRowsForD1 } from "@scalius/database/client";
import { orderEvents, orders } from "@scalius/database/schema";
import type { AppliedAppDiscount, AppDiscountTarget } from "@scalius/shared/checkout-app-facts";
import { sha256Hex } from "@scalius/shared/hash";
import { BUYER_HISTORY_LIMIT } from "@scalius/shared/order-state";
import { inJsonArray } from "../../utils/in-json-array";
import { qualifiedColumn } from "../../utils/qualified-column";
import { isRecord } from "@scalius/shared/record";
import { appDiscountReductionsSql } from "./discount-now";
import { writeOrderRow } from "./order-rows";

export const ORDER_APP_FACT_KINDS = ["app_discount", "app_risk"] as const;
export type OrderAppFactKind = (typeof ORDER_APP_FACT_KINDS)[number];

/** An app discount as the order recorded it. */
export interface OrderAppDiscountFact {
  pluginId: string;
  appName: string;
  title: string;
  code: string | null;
  target: AppDiscountTarget;
  currencyCode: string;
  /** Off the items. */
  amountMinor: number;
  /** Off delivery. */
  shippingAmountMinor: number;
  lines: Array<{ orderItemId: string; amountMinor: number }>;
}

/** An app's advisory risk check of the order: shown to the merchant, never acted on. */
export interface OrderAppRiskCheck {
  pluginId: string;
  appName: string;
  level: "low" | "medium" | "high";
  reasons: string[];
  checkedAt: Date;
}

// id, order_id, kind, body, data, actor_id (created_at is a SQL literal).
const ORDER_EVENT_PARAMETERS_PER_ROW = 6;

/** The `app_discount` rows of a committing order (statements for its batch). */
export function buildAppDiscountFactInserts(
  db: Database,
  input: {
    orderId: string;
    currencyCode: string;
    discounts: readonly AppliedAppDiscount[];
    /** Tax allocation line id → order item id. */
    orderItemIdByLineId: ReadonlyMap<string, string>;
  },
) {
  const rows = input.discounts.map((discount) => {
    const fact: OrderAppDiscountFact = {
      pluginId: discount.pluginId,
      appName: discount.appName,
      title: discount.title,
      code: discount.code,
      target: discount.target,
      currencyCode: input.currencyCode,
      amountMinor: discount.amountMinor,
      shippingAmountMinor: discount.shippingAmountMinor,
      lines: discount.lines.map((line) => {
        const orderItemId = input.orderItemIdByLineId.get(line.lineId);
        if (!orderItemId) throw new RangeError("An app discount names a line the order does not have.");
        return { orderItemId, amountMinor: line.amountMinor };
      }),
    };
    return {
      id: `oev_app${nanoid(16)}`,
      orderId: input.orderId,
      kind: "app_discount" as const,
      body: null,
      data: JSON.stringify(fact),
      actorId: null,
      createdAt: sql`unixepoch()`,
    };
  });
  return chunkRowsForD1(rows, ORDER_EVENT_PARAMETERS_PER_ROW).map((chunk) => db.insert(orderEvents).values(chunk));
}

function safeMinor(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseJson(value: string | null): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** The fact as it applies now: `reductions` is what order edits took off it since (`appDiscountReductionsSql`). */
export function parseAppDiscountFact(data: string | null, reductions: string | null): OrderAppDiscountFact | null {
  const value = parseJson(data);
  if (!isRecord(value)) return null;
  const less = (parseJson(reductions) ?? []) as Array<{ orderItemId: string | null; amountMinor: number }>;
  const taken = (orderItemId: string | null) => less.reduce((sum, one) => sum + (one.orderItemId === orderItemId ? Number(one.amountMinor) : 0), 0);
  const amountMinor = safeMinor(value.amountMinor);
  const shippingAmountMinor = safeMinor(value.shippingAmountMinor);
  const target = value.target;
  if (
    typeof value.pluginId !== "string" || typeof value.appName !== "string" || typeof value.title !== "string"
    || typeof value.currencyCode !== "string" || amountMinor === null || shippingAmountMinor === null
    || (target !== "order" && target !== "lines" && target !== "shipping") || !Array.isArray(value.lines)
  ) return null;
  const lines: OrderAppDiscountFact["lines"] = [];
  for (const line of value.lines) {
    const lineAmount = isRecord(line) ? safeMinor(line.amountMinor) : null;
    if (!isRecord(line) || typeof line.orderItemId !== "string" || lineAmount === null) return null;
    const now = lineAmount - taken(line.orderItemId);
    if (now > 0) lines.push({ orderItemId: line.orderItemId, amountMinor: now });
  }
  return {
    pluginId: value.pluginId,
    appName: value.appName,
    title: value.title,
    code: typeof value.code === "string" ? value.code : null,
    target,
    currencyCode: value.currencyCode,
    amountMinor: amountMinor - less.reduce((sum, one) => sum + (one.orderItemId === null ? 0 : Number(one.amountMinor)), 0),
    shippingAmountMinor: shippingAmountMinor - taken(null),
    lines,
  };
}

function parseAppRiskCheck(data: string | null, createdAt: number): OrderAppRiskCheck | null {
  const value = parseJson(data);
  if (!isRecord(value)) return null;
  const level = value.level;
  if (
    typeof value.pluginId !== "string" || typeof value.appName !== "string"
    || (level !== "low" && level !== "medium" && level !== "high") || !Array.isArray(value.reasons)
  ) return null;
  return {
    pluginId: value.pluginId,
    appName: value.appName,
    level,
    reasons: value.reasons.filter((reason): reason is string => typeof reason === "string").slice(0, 5),
    checkedAt: new Date(Number(createdAt) * 1000),
  };
}

/** The `app_discount` / `app_risk` rows of orders (one statement; batchable). */
export function selectOrderAppFactRows(db: Database, orderIds: readonly string[], kinds: readonly OrderAppFactKind[] = ORDER_APP_FACT_KINDS) {
  return db.select({ orderId: orderEvents.orderId, kind: orderEvents.kind, data: orderEvents.data, reductions: appDiscountReductionsSql(), createdAt: orderEvents.createdAt })
    .from(orderEvents)
    .where(and(
      orderIds.length === 1 ? eq(orderEvents.orderId, orderIds[0]!) : inArray(orderEvents.orderId, [...orderIds]),
      inArray(orderEvents.kind, [...kinds]),
    ))
    .orderBy(asc(orderEvents.createdAt), asc(orderEvents.id));
}

export type OrderAppFactRow = { orderId: string; kind: string; data: string | null; reductions: string | null; createdAt: number };

export function resolveOrderAppFacts(rows: readonly OrderAppFactRow[]): { discounts: OrderAppDiscountFact[]; riskChecks: OrderAppRiskCheck[] } {
  const discounts: OrderAppDiscountFact[] = [];
  const riskChecks: OrderAppRiskCheck[] = [];
  for (const row of rows) {
    if (row.kind === "app_discount") {
      const fact = parseAppDiscountFact(row.data, row.reductions);
      // Every unit it was on left the order: nothing of it is left to show.
      if (fact && fact.amountMinor + fact.shippingAmountMinor > 0) discounts.push(fact);
    } else if (row.kind === "app_risk") {
      const check = parseAppRiskCheck(row.data, row.createdAt);
      if (check) riskChecks.push(check);
    }
  }
  // Newest risk check first; discounts in the order they applied.
  riskChecks.sort((left, right) => right.checkedAt.getTime() - left.checkedAt.getTime() || left.pluginId.localeCompare(right.pluginId));
  return { discounts, riskChecks };
}

export async function listOrderAppFacts(db: Database, orderId: string) {
  return resolveOrderAppFacts(await selectOrderAppFactRows(db, [orderId]).all() as OrderAppFactRow[]);
}

/** A buyer's other orders in counts: what staff read on an order, and an app as `ctx.orders.riskHistory`. */
export interface OrderRiskHistory {
  orders: number;
  delivered: number;
  cancelled: number;
  /** Unpaid cash parcels that came back whole (the cash record), never a return after delivery. */
  returnedToSender: number;
  open: number;
}

const NO_HISTORY: OrderRiskHistory = { orders: 0, delivered: 0, cancelled: 0, returnedToSender: 0, open: 0 };

/**
 * `OrderRiskHistory` of the outer select's `orders` row, as JSON
 * (`parseOrderRiskHistory`): a column of the statement that already reads the
 * order. The same buyer is the same customer record, which an account's orders
 * are filed under too (customers/customer-identity.ts). The order itself,
 * unpaid online checkouts and deleted orders do not count; archived ones do.
 * An erased record has no history. It reads the buyer's newest
 * `BUYER_HISTORY_LIMIT` orders from `orders_customer_activity_idx`, never more.
 */
export function orderRiskHistorySql(): SQL<string> {
  const buyer = qualifiedColumn(orders.customerId);
  const count = (condition: SQL) => sql`COALESCE(SUM(CASE WHEN ${condition} THEN 1 ELSE 0 END), 0)`;
  return sql<string>`(SELECT json_object(
      'orders', COUNT(theirs.id),
      'delivered', ${count(sql`theirs.status IN ('delivered', 'completed')`)},
      'cancelled', ${count(sql`theirs.status = 'cancelled'`)},
      'returnedToSender', ${count(sql`EXISTS (SELECT 1 FROM cod_tracking AS cash WHERE cash.order_id = theirs.id AND cash.cod_status = 'returned')`)},
      'open', ${count(sql`theirs.status IN ('pending', 'processing', 'confirmed', 'shipped')`)}
    ) FROM (
      SELECT other.id AS id, other.status AS status FROM orders AS other
      WHERE other.customer_id = ${buyer} AND other.deleted_at IS NULL AND other.status <> 'incomplete' AND other.id <> ${qualifiedColumn(orders.id)}
        AND NOT EXISTS (SELECT 1 FROM customers AS erased WHERE erased.id = ${buyer} AND erased.erased_at IS NOT NULL)
      ORDER BY other.created_at DESC LIMIT ${sql.raw(String(BUYER_HISTORY_LIMIT))}
    ) AS theirs)`;
}

export function parseOrderRiskHistory(data: string | null): OrderRiskHistory {
  const value = parseJson(data);
  if (!isRecord(value)) return NO_HISTORY;
  const count = (key: keyof OrderRiskHistory) => Math.max(0, Number(value[key]) || 0);
  return { orders: count("orders"), delivered: count("delivered"), cancelled: count("cancelled"), returnedToSender: count("returnedToSender"), open: count("open") };
}

/** `orderRiskHistorySql` for a set of orders, in one statement. */
export async function readOrderRiskHistory(db: Database, orderIds: readonly string[]): Promise<Map<string, OrderRiskHistory>> {
  if (orderIds.length === 0) return new Map();
  const rows = await db.select({ id: orders.id, history: orderRiskHistorySql() }).from(orders).where(inJsonArray(orders.id, orderIds)).all();
  return new Map(rows.map((row) => [row.id, parseOrderRiskHistory(row.history)]));
}

/**
 * Records apps' risk checks of an order: one row per app, so a retried check
 * (the same order and app) adds nothing. A lost row never touches the order.
 */
export async function recordAppRiskChecks(
  db: Database,
  orderId: string,
  checks: ReadonlyArray<{ pluginId: string; appName: string; level: OrderAppRiskCheck["level"]; reasons: readonly string[] }>,
): Promise<void> {
  if (checks.length === 0) return;
  const rows = await Promise.all(checks.map(async (check) => ({
    id: `oev_risk${(await sha256Hex(`order-app-risk\0${orderId}\0${check.pluginId}`)).slice(0, 32)}`,
    orderId,
    kind: "app_risk" as const,
    body: null,
    data: JSON.stringify({ pluginId: check.pluginId, appName: check.appName, level: check.level, reasons: check.reasons.slice(0, 5) }),
    actorId: null,
    createdAt: sql`unixepoch()`,
  })));
  for (const chunk of chunkRowsForD1(rows, ORDER_EVENT_PARAMETERS_PER_ROW)) {
    await writeOrderRow(db, orderId, db.insert(orderEvents).values(chunk).onConflictDoNothing({ target: orderEvents.id }));
  }
}
