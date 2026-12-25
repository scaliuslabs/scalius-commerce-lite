// At most so many messages to one person in a moving window: the week's
// marketing messages of a customer, the day's service messages of one app to
// one contact. The recent sends are one `system_kv` row, a list of times that
// expires one window after the last. A place is taken before the send and given
// back by a send that certainly did not go.
import type { Database } from "@scalius/database/client";
import { systemKv } from "@scalius/database/schema";
import { and, eq } from "drizzle-orm";

const CLAIM_ATTEMPTS = 5;

/** Who is counted (`key`, the row) and over how long. */
export interface SendWindow { key: string; seconds: number }

function timesOf(value: string | undefined): number[] {
    try {
        const parsed = JSON.parse(value ?? "[]") as unknown;
        return Array.isArray(parsed) ? parsed.filter((time): time is number => typeof time === "number") : [];
    } catch {
        return [];
    }
}

async function readSends(db: Database, { key }: SendWindow): Promise<string | undefined> {
    return (await db.select({ value: systemKv.value }).from(systemKv).where(eq(systemKv.key, key)).get())?.value;
}

/** Writes the list only while it is still what was read; false when another send changed it first. */
async function replaceSends(db: Database, { key, seconds }: SendWindow, read: string | undefined, times: number[]): Promise<boolean> {
    const values = { key, value: JSON.stringify(times), expiresAt: Math.max(...times) + seconds };
    const written = read === undefined
        ? await db.insert(systemKv).values(values).onConflictDoNothing().returning({ key: systemKv.key })
        : await db.update(systemKv).set({ value: values.value, expiresAt: values.expiresAt })
            .where(and(eq(systemKv.key, key), eq(systemKv.value, read))).returning({ key: systemKv.key });
    return written.length > 0;
}

/**
 * Takes a place, or says when the next one is free. Racing sends never pass the
 * limit together (compare-and-set on the list).
 */
export async function claimSend(db: Database, window: SendWindow, limit: number, now: number): Promise<{ ok: true } | { ok: false; freeAt: number }> {
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
        const read = await readSends(db, window);
        const recent = timesOf(read).filter((time) => time > now - window.seconds).sort((left, right) => left - right);
        if (recent.length >= limit) return { ok: false, freeAt: recent[recent.length - limit]! + window.seconds };
        if (await replaceSends(db, window, read, [...recent, now])) return { ok: true };
    }
    // Five other sends to one person in the same instant: later is safe.
    return { ok: false, freeAt: now + 60 };
}

/** Gives back the place a claim at `at` took, after a send that did not go. */
export async function releaseSend(db: Database, window: SendWindow, at: number): Promise<void> {
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
        const read = await readSends(db, window);
        const times = timesOf(read);
        const index = times.indexOf(at);
        if (read === undefined || index < 0) return;
        const left = times.filter((_, position) => position !== index);
        if (left.length > 0) {
            if (await replaceSends(db, window, read, left)) return;
            continue;
        }
        const gone = await db.delete(systemKv).where(and(eq(systemKv.key, window.key), eq(systemKv.value, read))).returning({ key: systemKv.key });
        if (gone.length > 0) return;
    }
}
