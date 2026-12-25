// Pay links: one private link that lets its holder see what an order is for
// and pay what it owes online. A link is a row in `order_receipts` (a hashed,
// expiring, revocable proof of one order) with its own token prefix, so it
// never opens the receipt itself: address, phone, downloads and messages stay
// behind the buyer's own proof (`receipts.ts`).
//
// Only the token's SHA-256 is stored, and a link is found by it: the token is
// random, so there is nothing to compare character by character.
import type { Database } from "@scalius/database/client";
import { orderReceipts } from "@scalius/database/schema";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { hashOrderReceiptToken, recordOrderReceipt } from "./receipts";

export const PAY_LINK_SOURCE = "pay_link";
/** Long enough for a buyer who pays at the end of the month; staff can turn a link off at any time. */
export const PAY_LINK_TTL_SECONDS = 60 * 60 * 24 * 30;

export type PayLinkState = "active" | "expired" | "off";

export function isPayLinkToken(value: string | null | undefined): value is string {
  return typeof value === "string" && /^pay_[A-Za-z0-9_-]{21}$/.test(value);
}

/** A new link for the order, as its storefront path. The token is returned once and never stored or logged. */
export async function issuePayLink(
  db: Database,
  input: { orderId: string; nowSeconds?: number },
): Promise<{ path: string; expiresAt: number }> {
  const token = `pay_${nanoid()}`;
  const { expiresAt } = await recordOrderReceipt(db, {
    orderId: input.orderId,
    token,
    source: PAY_LINK_SOURCE,
    nowSeconds: input.nowSeconds,
    ttlSeconds: PAY_LINK_TTL_SECONDS,
  });
  return { path: `/pay/${token}`, expiresAt };
}

/** The order a link is for and whether it still opens it; null when no such link was ever made (or it was swept). */
export async function readPayLink(
  db: Database,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ orderId: string; state: PayLinkState } | null> {
  if (!isPayLinkToken(token)) return null;
  const row = await db
    .select({ orderId: orderReceipts.orderId, status: orderReceipts.status, expiresAt: orderReceipts.expiresAt })
    .from(orderReceipts)
    .where(and(eq(orderReceipts.tokenHash, await hashOrderReceiptToken(token)), eq(orderReceipts.source, PAY_LINK_SOURCE)))
    .get();
  if (!row) return null;
  return { orderId: row.orderId, state: row.status !== "active" ? "off" : row.expiresAt <= nowSeconds ? "expired" : "active" };
}

const activeLinksOf = (orderId: string, nowSeconds: number) => and(
  eq(orderReceipts.orderId, orderId),
  eq(orderReceipts.source, PAY_LINK_SOURCE),
  eq(orderReceipts.status, "active"),
  gt(orderReceipts.expiresAt, nowSeconds),
);

/** The order's links that still open, for staff: how many, and until when. */
export async function activePayLinks(
  db: Database,
  orderId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ count: number; expiresAt: number | null }> {
  const rows = await db.select({ expiresAt: orderReceipts.expiresAt }).from(orderReceipts)
    .where(activeLinksOf(orderId, nowSeconds)).orderBy(desc(orderReceipts.expiresAt)).all();
  return { count: rows.length, expiresAt: rows[0]?.expiresAt ?? null };
}

/** Turns off every link of the order, in the batch of the change that ends paying it online; a payment already started with one still lands. */
export function turnOffPayLinksStatement(db: Database, orderId: string, nowSeconds = Math.floor(Date.now() / 1000)) {
  return db.update(orderReceipts)
    .set({ status: "cancelled", updatedAt: sql`unixepoch()` })
    .where(activeLinksOf(orderId, nowSeconds))
    .returning({ tokenHash: orderReceipts.tokenHash });
}

export async function turnOffPayLinks(db: Database, orderId: string): Promise<number> {
  return (await turnOffPayLinksStatement(db, orderId)).length;
}
