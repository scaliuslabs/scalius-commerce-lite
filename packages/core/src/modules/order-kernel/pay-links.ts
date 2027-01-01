// Pay links: one private link that lets its holder see what an order is for
// and pay what it owes online. A link is a row in `order_receipts` (a hashed,
// expiring, revocable proof of one order) with its own token prefix, so it
// never opens the receipt itself: address, phone, downloads and messages stay
// behind the buyer's own proof (`receipts.ts`).
//
// Only the token's SHA-256 is stored, and a link is found by it: nobody can
// guess the token, so there is nothing to compare character by character. It is
// random, or for a link a message carries derived from the message and the
// store's key: every try of that message then says the same, which a sender
// that dedupes asks for (`for.message`).
//
// "Off" is a state of the order: a row with no link of its own stands while
// staff have the order's links turned off, so an order email or a message
// still queued makes none. Only staff sending a new link turns them on again.
import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import { orderReceipts } from "@scalius/database/schema";
import { and, desc, eq, gt, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { bytesToBase64Url } from "@scalius/shared/base64url";
import { payLinkHmacSha256Hex } from "../../utils/credential-encryption";
import { writeOrderRows } from "./order-rows";
import { hashOrderReceiptToken } from "./receipts";

export const PAY_LINK_SOURCE = "pay_link";
const PAY_LINKS_OFF_SOURCE = "pay_link_off";
/** A turn-off never runs out (the largest time the column holds on every database). */
const NEVER = 2_147_483_647;
/** Long enough for a buyer who pays at the end of the month; staff can turn a link off at any time. */
export const PAY_LINK_TTL_SECONDS = 60 * 60 * 24 * 30;

export type PayLinkState = "active" | "expired" | "off";

export function isPayLinkToken(value: string | null | undefined): value is string {
  return typeof value === "string" && /^pay_[A-Za-z0-9_-]{21}$/.test(value);
}

const timesOff = (orderId: string) => sql<number>`(SELECT count(*) FROM ${orderReceipts}
  WHERE ${orderReceipts.orderId} = ${orderId} AND ${orderReceipts.source} = ${PAY_LINKS_OFF_SOURCE})`.mapWith(Number);
const linksOff = (orderId: string): SQL => sql`EXISTS (SELECT 1 FROM ${orderReceipts}
  WHERE ${orderReceipts.orderId} = ${orderId} AND ${orderReceipts.source} = ${PAY_LINKS_OFF_SOURCE} AND ${orderReceipts.status} = 'active')`;

const turnOnStatement = (db: Database, orderId: string) => db.update(orderReceipts)
  .set({ status: "cancelled", updatedAt: sql`unixepoch()` })
  .where(and(eq(orderReceipts.orderId, orderId), eq(orderReceipts.source, PAY_LINKS_OFF_SOURCE), eq(orderReceipts.status, "active")));

const PAY_LINKS_OFF_GUARD = "pay_links_off";

/** The message a link goes out with: what names it at every try, and the store's credential key. */
export interface PayLinkMessage { id: string; secret: string }

async function payLinkToken(orderId: string, message: PayLinkMessage | undefined): Promise<string> {
  if (!message) return `pay_${nanoid()}`;
  const digest = await payLinkHmacSha256Hex(message.secret, `pay-link:v1:${orderId}:${message.id}`);
  return `pay_${bytesToBase64Url(Uint8Array.from(digest.match(/../g)!, (pair) => Number.parseInt(pair, 16))).slice(0, 21)}`;
}

/**
 * A new link for the order, as its storefront path; the same one again for
 * another try of the same `message`. The token is never stored or logged. Staff's own (`for: "staff"`) turns the
 * order's links on; one a message carries is made only while they are on, and
 * for a queued message only if nobody turned them off since (`turnedOff`,
 * `allowPayLinks`): null when it may not be.
 */
export async function issuePayLink(
  db: Database,
  input: { orderId: string; for: "staff" | "message"; message?: PayLinkMessage; turnedOff?: number; nowSeconds?: number },
): Promise<{ path: string; expiresAt: number } | null> {
  const token = await payLinkToken(input.orderId, input.message);
  const expiresAt = (input.nowSeconds ?? Math.floor(Date.now() / 1000)) + PAY_LINK_TTL_SECONDS;
  try {
    await writeOrderRows(db, input.orderId, [
      input.for === "staff"
        ? turnOnStatement(db, input.orderId)
        : buildBatchGuard(db, and(
          sql`NOT ${linksOff(input.orderId)}`,
          input.turnedOff === undefined ? undefined : sql`${timesOff(input.orderId)} = ${input.turnedOff}`,
        )!, PAY_LINKS_OFF_GUARD),
      db.insert(orderReceipts).values({
        tokenHash: await hashOrderReceiptToken(token),
        orderId: input.orderId,
        source: PAY_LINK_SOURCE,
        status: "active",
        expiresAt,
        createdAt: sql`unixepoch()`,
        updatedAt: sql`unixepoch()`,
      }).onConflictDoUpdate({
        target: orderReceipts.tokenHash,
        set: { status: "active", expiresAt, updatedAt: sql`unixepoch()` },
      }),
    ]);
  } catch (error) {
    if (isBatchGuardError(error, PAY_LINKS_OFF_GUARD)) return null;
    throw error;
  }
  return { path: `/pay/${token}`, expiresAt };
}

/** Staff send a link by message: the order's links are on, and the message carries how often they were off before it. */
export async function allowPayLinks(db: Database, orderId: string): Promise<{ turnedOff: number }> {
  const [, rows] = await writeOrderRows(db, orderId, [
    turnOnStatement(db, orderId),
    db.select({ turnedOff: sql<number>`count(*)`.mapWith(Number) }).from(orderReceipts)
      .where(and(eq(orderReceipts.orderId, orderId), eq(orderReceipts.source, PAY_LINKS_OFF_SOURCE))),
  ]) as [unknown, Array<{ turnedOff: number }>];
  return { turnedOff: rows[0]?.turnedOff ?? 0 };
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

/** The order's links for staff: how many still open it and until when, and whether staff turned them off. */
export async function payLinksOf(
  db: Database,
  orderId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ count: number; expiresAt: number | null; off: boolean }> {
  const rows = await db.select({ source: orderReceipts.source, expiresAt: orderReceipts.expiresAt }).from(orderReceipts)
    .where(and(eq(orderReceipts.orderId, orderId), eq(orderReceipts.status, "active"), gt(orderReceipts.expiresAt, nowSeconds)))
    .orderBy(desc(orderReceipts.expiresAt)).all();
  const links = rows.filter((row) => row.source === PAY_LINK_SOURCE);
  return { count: links.length, expiresAt: links[0]?.expiresAt ?? null, off: rows.some((row) => row.source === PAY_LINKS_OFF_SOURCE) };
}

/**
 * Turns off the order's links, those a message has yet to carry included, in
 * the batch of the change that ends paying it online. A payment already
 * started with one still lands.
 */
export function turnOffPayLinksStatements(db: Database, orderId: string, nowSeconds = Math.floor(Date.now() / 1000)) {
  return [
    db.update(orderReceipts).set({ status: "cancelled", updatedAt: sql`unixepoch()` }).where(activeLinksOf(orderId, nowSeconds)),
    turnOnStatement(db, orderId),
    db.insert(orderReceipts).values({
      tokenHash: `${PAY_LINKS_OFF_SOURCE}:${nanoid()}`,
      orderId,
      source: PAY_LINKS_OFF_SOURCE,
      status: "active",
      expiresAt: NEVER,
      createdAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    }),
  ] as const;
}

/** False when they were off already. */
export async function turnOffPayLinks(db: Database, orderId: string): Promise<boolean> {
  if ((await payLinksOf(db, orderId)).off) return false;
  await writeOrderRows(db, orderId, turnOffPayLinksStatements(db, orderId));
  return true;
}
