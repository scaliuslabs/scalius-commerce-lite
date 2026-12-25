// What every marketing message keeps to, whichever app sends it (Settings,
// Customer accounts, Marketing): quiet hours on the customer's own clock and a
// weekly limit per customer over all apps. The recent sends of one customer
// are one `system_kv` row, a list of times that expires a week after the last.

import type { Database } from "@scalius/database/client";
import { systemKv } from "@scalius/database/schema";
import type { MarketingConsentSettings } from "@scalius/shared/customer-marketing";
import { countryTimeZones, quietUntil } from "@scalius/shared/quiet-hours";
import { and, eq } from "drizzle-orm";

const WEEK = 7 * 24 * 60 * 60;
const CLAIM_ATTEMPTS = 5;

/** When a marketing message may go to a customer in `country` (epoch seconds): `now`, or the end of their night. */
export function marketingSendTime(
    sending: MarketingConsentSettings["sending"],
    input: { country: string | null; storeTimeZone: string; now: number },
): number {
    const zones = countryTimeZones(input.country);
    // A country across several zones that holds the store's is judged by all of them, the store's first.
    const ordered = zones.includes(input.storeTimeZone) ? [input.storeTimeZone, ...zones.filter((zone) => zone !== input.storeTimeZone)] : zones;
    return quietUntil(input.now, ordered.length > 0 ? ordered : [input.storeTimeZone], sending);
}

const sendsKey = (customerId: string) => `marketing-sends:${customerId}`;

function timesOf(value: string | undefined): number[] {
    try {
        const parsed = JSON.parse(value ?? "[]") as unknown;
        return Array.isArray(parsed) ? parsed.filter((time): time is number => typeof time === "number") : [];
    } catch {
        return [];
    }
}

async function readSends(db: Database, customerId: string): Promise<string | undefined> {
    return (await db.select({ value: systemKv.value }).from(systemKv).where(eq(systemKv.key, sendsKey(customerId))).get())?.value;
}

/** Writes the list only while it is still what was read; false when another send changed it first. */
async function replaceSends(db: Database, customerId: string, read: string | undefined, times: number[]): Promise<boolean> {
    const values = { key: sendsKey(customerId), value: JSON.stringify(times), expiresAt: Math.max(...times) + WEEK };
    const written = read === undefined
        ? await db.insert(systemKv).values(values).onConflictDoNothing().returning({ key: systemKv.key })
        : await db.update(systemKv).set({ value: values.value, expiresAt: values.expiresAt })
            .where(and(eq(systemKv.key, values.key), eq(systemKv.value, read))).returning({ key: systemKv.key });
    return written.length > 0;
}

/**
 * Takes one of the customer's marketing messages of the last 7 days, before
 * the send: `ok`, or when the next one is free. Racing sends never pass the
 * limit together (compare-and-set on the list). A send known to have failed
 * gives its place back (`releaseMarketingSend`).
 */
export async function claimMarketingSend(
    db: Database,
    input: { customerId: string; weeklyLimit: number; now: number },
): Promise<{ ok: true } | { ok: false; freeAt: number }> {
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
        const read = await readSends(db, input.customerId);
        const recent = timesOf(read).filter((time) => time > input.now - WEEK).sort((left, right) => left - right);
        if (recent.length >= input.weeklyLimit) return { ok: false, freeAt: recent[recent.length - input.weeklyLimit]! + WEEK };
        if (await replaceSends(db, input.customerId, read, [...recent, input.now])) return { ok: true };
    }
    // Five other sends to one customer in the same instant: later is safe.
    return { ok: false, freeAt: input.now + 60 };
}

/** Gives back the place a claim at `at` took, after a send that did not go. */
export async function releaseMarketingSend(db: Database, input: { customerId: string; at: number }): Promise<void> {
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
        const read = await readSends(db, input.customerId);
        const times = timesOf(read);
        const index = times.indexOf(input.at);
        if (read === undefined || index < 0) return;
        const left = times.filter((_, position) => position !== index);
        if (left.length > 0) {
            if (await replaceSends(db, input.customerId, read, left)) return;
            continue;
        }
        const gone = await db.delete(systemKv).where(and(eq(systemKv.key, sendsKey(input.customerId)), eq(systemKv.value, read))).returning({ key: systemKv.key });
        if (gone.length > 0) return;
    }
}
