// Rows that only matter until a time: codes, attempt windows, sessions and short records. One table
// says which rows are over, when, and how many a run takes; one maintenance job works it through in
// one trip to the database.
import type { Database } from "@scalius/database/client";
import { safeBatch } from "@scalius/database/client";
import {
  adminIdentityHandoffEvents, adminSetupRateLimits, agentStorefrontContexts, appSignIns, authOtpDeliveryReceipts, customerAuthOtpChallenges,
  customerAuthOtpRateLimits, customerSessions, orderPaymentRecoveryChallenges, scannerTokenClaims, searchRankings, staffAuthAttempts,
} from "@scalius/database/schema";
import { and, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { AnySQLiteColumn, AnySQLiteTable } from "drizzle-orm/sqlite-core";

const HOUR = 3_600;
const DAY = 24 * HOUR;

interface ExpiredRows {
  table: AnySQLiteTable;
  /** What names the rows to write: the primary key, or its first column where that names a few rows (`over` is asked again of each). */
  key: AnySQLiteColumn<{ data: string; notNull: true }>;
  /** The rows that are over at `now` (unix seconds). An OR across indexes scans the table: give each side as its own part. */
  over(now: number): Array<SQL | undefined>;
  /** What to write to them. Without it they are deleted. */
  end?(now: number): Record<string, unknown>;
  /** The most rows a run takes from each part. */
  perRun: number;
}

const receipts = authOtpDeliveryReceipts;
/** The code of a delivery receipt expired by `at`; one with no expiry counts as a ten-minute code. */
const codeExpiredBy = (at: number) => or(lte(receipts.otpExpiresAt, at), and(isNull(receipts.otpExpiresAt), lte(receipts.createdAt, at - 600)));
/** A code is over when it expired, or an hour after it was used or locked. */
const codeOver = (table: typeof customerAuthOtpChallenges | typeof orderPaymentRecoveryChallenges, now: number) =>
  or(lte(table.expiresAt, now), and(ne(table.status, "pending"), lte(table.updatedAt, now - HOUR)));
const contexts = agentStorefrontContexts;

export const EXPIRED_ROWS = {
  signInCodes: {
    table: customerAuthOtpChallenges, key: customerAuthOtpChallenges.otpKey, perRun: 200,
    over: (now) => [codeOver(customerAuthOtpChallenges, now)],
  },
  // A receipt whose code expired unsent ends (a send still under way finishes first), and goes an hour after its code.
  unsentReceipts: {
    table: receipts, key: receipts.id, perRun: 500,
    over: (now) => [and(codeExpiredBy(now), or(
      inArray(receipts.status, ["pending", "failed"]),
      and(eq(receipts.status, "processing"), lte(receipts.claimExpiresAt, now)),
    ))],
    end: (now) => ({ status: "expired", claimId: null, claimExpiresAt: null, updatedAt: now }),
  },
  receipts: { table: receipts, key: receipts.id, perRun: 500, over: (now) => [codeExpiredBy(now - HOUR)] },
  orderCodes: {
    table: orderPaymentRecoveryChallenges, key: orderPaymentRecoveryChallenges.challengeKey, perRun: 200,
    over: (now) => [codeOver(orderPaymentRecoveryChallenges, now)],
  },
  customerAttempts: {
    table: customerAuthOtpRateLimits, key: customerAuthOtpRateLimits.key, perRun: 200,
    over: (now) => [lte(customerAuthOtpRateLimits.windowExpiresAt, now)],
  },
  // Milliseconds. Every window is 15 minutes long (auth/staff-attempts.ts).
  staffAttempts: {
    table: staffAuthAttempts, key: staffAuthAttempts.key, perRun: 200,
    over: (now) => [lte(staffAuthAttempts.windowStartedAt, (now - 900) * 1000)],
  },
  setupAttempts: {
    table: adminSetupRateLimits, key: adminSetupRateLimits.key, perRun: 200,
    over: (now) => [lte(adminSetupRateLimits.windowExpiresAt, now)],
  },
  // Expired, or signed out for a week: three ranges of (revoked_at, expires_at).
  customerSessions: {
    table: customerSessions, key: customerSessions.tokenHash, perRun: 200,
    over: (now) => [
      and(isNull(customerSessions.revokedAt), lte(customerSessions.expiresAt, now)),
      lte(customerSessions.revokedAt, now - 7 * DAY),
      and(gt(customerSessions.revokedAt, now - 7 * DAY), lte(customerSessions.expiresAt, now)),
    ],
  },
  scannerSessions: {
    table: scannerTokenClaims, key: scannerTokenClaims.tokenHash, perRun: 200,
    over: (now) => [or(
      and(isNull(scannerTokenClaims.consumedAt), lte(scannerTokenClaims.expiresAt, now)),
      and(isNotNull(scannerTokenClaims.consumedAt), or(isNull(scannerTokenClaims.sessionExpiresAt), lte(scannerTokenClaims.sessionExpiresAt, now))),
    )],
  },
  // Codes nobody allowed, and devices whose sign-in to an app is past its end.
  appSignIns: { table: appSignIns, key: appSignIns.id, perRun: 200, over: (now) => [lte(appSignIns.expiresAt, now)] },
  // What search apps answered. A flood of made-up searches adds at most the day's limit of them, so a run takes many.
  searchRankings: { table: searchRankings, key: searchRankings.words, perRun: 2_000, over: (now) => [lte(searchRankings.expiresAt, now)] },
  // A browser's cart context goes; a buyer agent's lives as long as its grant, so it only ends, without the buyer's phone.
  browserContexts: {
    table: contexts, key: contexts.id, perRun: 200,
    over: (now) => [
      and(eq(contexts.status, "active"), lte(contexts.expiresAt, new Date(now * 1000)), isNull(contexts.grantId)),
      and(inArray(contexts.status, ["closed", "expired", "revoked"]), isNull(contexts.grantId)),
    ],
  },
  agentContexts: {
    table: contexts, key: contexts.id, perRun: 200,
    over: (now) => [and(eq(contexts.status, "active"), lte(contexts.expiresAt, new Date(now * 1000)), isNotNull(contexts.grantId))],
    end: (now) => ({ status: "expired", closedAt: new Date(now * 1000), customerPhone: null, updatedAt: new Date(now * 1000) }),
  },
  // Also the ledger that makes a handoff token work once; kept 90 days for the audit.
  identityHandoffs: {
    table: adminIdentityHandoffEvents, key: adminIdentityHandoffEvents.id, perRun: 200,
    over: (now) => [lt(adminIdentityHandoffEvents.tokenExpiresAt, now - 90 * DAY)],
  },
} satisfies Record<string, ExpiredRows>;

/**
 * Deletes or ends the rows that are over, in one batch. `share` scales how many a run takes. A row renewed meanwhile
 * stays: PostgreSQL checks the condition again on the row as it is then. Returns the rows done by name, idle names left out.
 */
export async function clearExpiredRows(
  db: Database,
  now: number,
  share: (perRun: number) => number = (perRun) => perRun,
): Promise<Partial<Record<keyof typeof EXPIRED_ROWS, number>>> {
  const names: Array<keyof typeof EXPIRED_ROWS> = [];
  const statements: Array<BatchItem<"sqlite">> = [];
  for (const [name, { table, key, over, end, perRun }] of Object.entries(EXPIRED_ROWS) as Array<[keyof typeof EXPIRED_ROWS, ExpiredRows]>) {
    for (const part of over(now)) {
      // A CASE no index answers, so SQLite writes by key instead of walking everything that is over.
      const mine = and(inArray(key, db.select({ id: key }).from(table).where(part).limit(share(perRun))), sql`CASE WHEN ${part} THEN 1 ELSE 0 END = 1`);
      names.push(name);
      statements.push(end
        ? db.update(table).set(end(now)).where(mine).returning({ id: key })
        : db.delete(table).where(mine).returning({ id: key }));
    }
  }
  const results = await safeBatch(db, statements) as unknown[][];
  const done: Partial<Record<keyof typeof EXPIRED_ROWS, number>> = {};
  for (const [index, name] of names.entries()) if (results[index]!.length > 0) done[name] = (done[name] ?? 0) + results[index]!.length;
  return done;
}
