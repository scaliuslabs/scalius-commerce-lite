// src/modules/customers/standing-code.ts
// A new code on its way beside the one a buyer already holds. Whether the new
// one goes out is known only after the sender was asked, so until then both
// can be entered: `code_hash` holds the new one's digest and, behind it, that
// of the code it is to replace. Once the new one went out it stands alone; when
// it surely did not, the earlier one stands as before (without one the
// challenge is gone) and the next may be asked for at once. Should nobody
// settle it, both end with the challenge.
//
// The same for a sign-in code and an order's (the two challenge tables share
// these columns).

import { customerAuthOtpChallenges, orderPaymentRecoveryChallenges } from "@scalius/database/schema";
import { safeBatch, type Database } from "@scalius/database/client";
import { and, eq, not, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { refundOtpStoreChannelSend } from "./customer-auth-rate-limit";
import type { OtpDelivery } from "./otp-transport";

type CodeChallenges = typeof customerAuthOtpChallenges | typeof orderPaymentRecoveryChallenges;

/** A digest is 64 hex digits, so it is in the column whole or not at all. */
export const holdsCode = (table: CodeChallenges, digest: string): SQL => sql`instr(${table.codeHash}, ${digest}) > 0`;

const earlierStands = (table: CodeChallenges): SQL => sql`instr(${table.codeHash}, ' ') > 0`;

/** What a resend writes over its challenge; `live`: the code in it can still be entered. */
export function beside(table: CodeChallenges, live: SQL, next: { codeHash: string; expiresAt: number; createdAt: number }) {
    const whenLive = (kept: SQL, fresh: string | number) => sql`case when ${live} then ${kept} else ${fresh} end`;
    return {
        codeHash: whenLive(sql`${next.codeHash} || ' ' || substr(${table.codeHash}, 1, 64)`, next.codeHash),
        // The tries on the code that stands go on counting; the new one's start when it went out.
        attempts: whenLive(sql`${table.attempts}`, 0),
        createdAt: whenLive(sql`${table.createdAt}`, next.createdAt),
        expiresAt: whenLive(sql`max(${table.expiresAt}, ${next.expiresAt})`, next.expiresAt),
    };
}

export const replacesCode = (table: CodeChallenges) => earlierStands(table).mapWith(Boolean);

const challengesOf = ({ purpose }: OtpDelivery) => (purpose === "order_payment_recovery" || purpose === "order_lookup"
    ? { table: orderPaymentRecoveryChallenges, key: orderPaymentRecoveryChallenges.challengeKey }
    : { table: customerAuthOtpChallenges, key: customerAuthOtpChallenges.otpKey });

const ofDelivery = (delivery: OtpDelivery, table: CodeChallenges, key: ReturnType<typeof challengesOf>["key"]) =>
    and(eq(key, delivery.challengeKey), eq(table.deliveryKey, delivery.deliveryKey));

/** The new code went out: the one it replaces ends. */
export async function codeWentOut(db: Database, delivery: OtpDelivery): Promise<void> {
    if (!delivery.replaces) return;
    const { table, key } = challengesOf(delivery);
    const now = Math.floor(Date.now() / 1000);
    await db.update(table as typeof customerAuthOtpChallenges).set({
        codeHash: sql`substr(${table.codeHash}, 1, 64)`,
        status: "pending",
        attempts: 0,
        createdAt: now,
        updatedAt: now,
        // Whoever signed in with the earlier one meanwhile needs none any more.
    }).where(and(ofDelivery(delivery, table, key), earlierStands(table), sql`${table.status} <> 'consumed'`));
}

/** The new code surely did not go: what stood before stands, nothing is counted, and another may be asked for at once. */
export async function codeDidNotGo(db: Database, delivery: OtpDelivery, hashKey: string | undefined): Promise<void> {
    const { table, key } = challengesOf(delivery);
    const now = Math.floor(Date.now() / 1000);
    const mine = ofDelivery(delivery, table, key);
    await safeBatch(db, [
        db.delete(table).where(and(mine, not(earlierStands(table)))),
        db.update(table as typeof customerAuthOtpChallenges)
            .set({ codeHash: sql`substr(${table.codeHash}, 66)`, resendAvailableAt: now, updatedAt: now })
            .where(and(mine, earlierStands(table))),
    ] as [BatchItem<"sqlite">, BatchItem<"sqlite">]);
    if (!delivery.ceilingFull) await refundOtpStoreChannelSend(db, { channel: delivery.channel, hashKey });
}
