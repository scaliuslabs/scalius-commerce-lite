import { sweepExpiredRows } from "../../utils/sweep-expired-rows";
import { customerAuthOtpRateLimits } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { and, eq, gt, gte, lt, lte, or, sql } from "drizzle-orm";
import { RateLimitError } from "@scalius/core/errors";
import { sha256Hex } from "@scalius/shared/hash";
import { rateLimitHmacSha256Hex } from "../../utils/credential-encryption";
import { CODE_LIMIT_REACHED_REASON, CODE_RECENTLY_SENT_REASON } from "@scalius/shared/customer-auth-policy";

/**
 * Rate limits that can't be turned against a buyer.
 * - Per contact AND sender (email/phone/order reference + IP): stops one source
 *   from flooding a contact without touching anyone else's requests.
 * - Per contact overall: a higher ceiling that caps inbox/SMS spam from many
 *   sources. When it trips, the last code already sent stays usable longer
 *   (see sendOtp), so an attacker can't strand the owner.
 * - Per IP: only a generous flood ceiling, because Bangladeshi carriers put
 *   many buyers behind one CGNAT address.
 * - Per store and channel: a ceiling on the codes the whole store sends an
 *   hour. Per-IP buckets do not bound a sender that rotates addresses (an IPv4
 *   proxy pool), and every code on a paid channel is a bill. Sixty contacts at
 *   their own hourly ceiling (600) is far above a store's real sign-in peak and
 *   still caps a rotating flood at 600 messages an hour per channel. Only a
 *   code that is sent counts, and once the ceiling is full only a buyer with
 *   an account still gets one; nobody else is told the difference.
 * The resend cooldown escalates with the contact's recent sends (60 s, 2 min,
 * 4 min … up to 10 min).
 */
export const OTP_CONTACT_SENDER_RATE_LIMIT = { attempts: 5, windowSeconds: 15 * 60 } as const;
export const OTP_CONTACT_RATE_LIMIT = { attempts: 10, windowSeconds: 60 * 60 } as const;
export const OTP_IP_RATE_LIMIT = { attempts: 30, windowSeconds: 10 * 60 } as const;
export const OTP_STORE_CHANNEL_RATE_LIMIT = { attempts: 60 * OTP_CONTACT_RATE_LIMIT.attempts, windowSeconds: 60 * 60 } as const;
export const BASE_RESEND_COOLDOWN_SECONDS = 60;
const MAX_RESEND_COOLDOWN_SECONDS = 10 * 60;

export const OTP_RATE_LIMIT_MESSAGE = "Too many codes.";
export const OTP_CONTACT_CEILING_MESSAGE = "Too many codes. Enter the latest code we sent.";

export interface CleanupExpiredCustomerAuthOtpRateLimitsResult {
    scanned: number;
    deleted: number;
    limit: number;
    hasMore: boolean;
}

export interface OtpSendAllowance {
    /** Cooldown before the next code for these contacts, escalating with recent sends. */
    resendCooldownSeconds: number;
}

/** The refusal's `details.reason` while a contact's last code is still in its resend cooldown. */
export const OTP_RESEND_COOLDOWN_REASON = CODE_RECENTLY_SENT_REASON;
/** The refusal's `details.reason` once a contact's overall ceiling is reached (its latest code still works). */
export const OTP_CONTACT_CEILING_REASON = CODE_LIMIT_REACHED_REASON;

/** Thrown when a contact's overall ceiling (not one sender's) is reached. */
export class OtpContactCeilingError extends RateLimitError {
    constructor(retryAfterSeconds: number) {
        super(OTP_CONTACT_CEILING_MESSAGE, retryAfterSeconds, OTP_CONTACT_CEILING_REASON);
    }
}

interface OtpSendLimitInput {
    ip: string;
    identifiers: string[];
    hashKey?: string;
    nowSeconds?: number;
}

const limitedContacts = (identifiers: string[]) => [...new Set(identifiers.map((value) => value.trim().toLowerCase()).filter(Boolean))];

/**
 * Counts one code request against every contact it targets, per sender and
 * overall, and the caller's IP. Throws RateLimitError with the honest wait
 * (seconds until that bucket's window resets) once any bucket is full. The
 * store's channel ceiling is separate (countOtpStoreChannelSend): it counts
 * only codes that are sent.
 */
export async function enforceOtpSendRateLimits(db: Database, input: OtpSendLimitInput): Promise<OtpSendAllowance> {
    await enforceOtpSenderRateLimits(db, input);
    return enforceOtpContactRateLimit(db, input);
}

/** The sender's part: this contact from this address, and the address's flood ceiling. */
export async function enforceOtpSenderRateLimits(db: Database, input: OtpSendLimitInput): Promise<void> {
    const nowSeconds = input.nowSeconds ?? currentUnixSeconds();
    const ip = input.ip.trim() || "unknown";
    for (const contact of limitedContacts(input.identifiers)) {
        const sender = await consumeRateLimitBucket(db, {
            scope: "identifier", subject: `${contact}|${ip}`, ...OTP_CONTACT_SENDER_RATE_LIMIT, hashKey: input.hashKey, nowSeconds,
        });
        if ("retryAfterSeconds" in sender) throw new RateLimitError(OTP_RATE_LIMIT_MESSAGE, sender.retryAfterSeconds);
    }
    const flood = await consumeRateLimitBucket(db, { scope: "ip", subject: ip, ...OTP_IP_RATE_LIMIT, hashKey: input.hashKey, nowSeconds });
    if ("retryAfterSeconds" in flood) throw new RateLimitError(OTP_RATE_LIMIT_MESSAGE, flood.retryAfterSeconds);
}

/**
 * The contact's own ceiling, whoever asks. Where a request must prove
 * something first (Track your order asks for a contact on the order), it is
 * counted after that, so a stranger cannot use it up for the buyer.
 */
export async function enforceOtpContactRateLimit(db: Database, input: Omit<OtpSendLimitInput, "ip">): Promise<OtpSendAllowance> {
    const nowSeconds = input.nowSeconds ?? currentUnixSeconds();
    let recentContactSends = 1;
    for (const contact of limitedContacts(input.identifiers)) {
        const overall = await consumeRateLimitBucket(db, {
            scope: "identifier", subject: contact, ...OTP_CONTACT_RATE_LIMIT, hashKey: input.hashKey, nowSeconds,
        });
        if ("retryAfterSeconds" in overall) throw new OtpContactCeilingError(overall.retryAfterSeconds);
        recentContactSends = Math.max(recentContactSends, overall.attempts);
    }
    return {
        resendCooldownSeconds: Math.min(
            MAX_RESEND_COOLDOWN_SECONDS,
            BASE_RESEND_COOLDOWN_SECONDS * 2 ** Math.max(0, recentContactSends - 2),
        ),
    };
}

/**
 * Track your order: wrong contacts one order reference takes in a day, from
 * every address together. Four digits are 10,000 guesses: at 20 a day one
 * order's take 250 days on average. A full day closes the contact check, never
 * the code to the order's own contact (`sendOrderLookupOtp`). A reference
 * that names no order counts the same, so a full day says nothing about it.
 */
export const ORDER_LOOKUP_MISS_LIMIT = { attempts: 20, windowSeconds: 24 * 60 * 60 } as const;

const orderLookupMissSubject = (referenceKey: string) => `order-lookup-miss|${referenceKey}`;

export function orderLookupMissKey(referenceKey: string, hashKey: string | undefined): Promise<string> {
    return buildCustomerAuthOtpRateLimitKey("identifier", orderLookupMissSubject(referenceKey), hashKey);
}

/** When the reference's day of wrong contacts is full: the second it ends; no row otherwise. */
export function orderLookupMissesFullQuery(db: Database, missKey: string, nowSeconds: number) {
    return db.select({ endsAt: customerAuthOtpRateLimits.windowExpiresAt }).from(customerAuthOtpRateLimits).where(and(
        eq(customerAuthOtpRateLimits.key, missKey),
        gt(customerAuthOtpRateLimits.windowExpiresAt, nowSeconds),
        gte(customerAuthOtpRateLimits.attempts, ORDER_LOOKUP_MISS_LIMIT.attempts),
    ));
}

/** Counts one wrong contact; the wait in seconds when the day was already full. */
export async function countOrderLookupMiss(
    db: Database,
    input: { referenceKey: string; hashKey?: string; nowSeconds: number },
): Promise<number | null> {
    const counted = await consumeRateLimitBucket(db, {
        scope: "identifier", subject: orderLookupMissSubject(input.referenceKey), ...ORDER_LOOKUP_MISS_LIMIT, hashKey: input.hashKey, nowSeconds: input.nowSeconds,
    });
    return "retryAfterSeconds" in counted ? counted.retryAfterSeconds : null;
}

const storeChannelSubject = (channel: string) => `store-channel|${channel.trim().toLowerCase()}`;

/**
 * Counts one code the store sends on this channel, atomically (a burst cannot
 * pass the ceiling); false when the hour's ceiling is full and nothing was
 * counted. A counted code that then does not go out (the resend cooldown
 * refused it) is given back with refundOtpStoreChannelSend.
 */
export async function countOtpStoreChannelSend(
    db: Database,
    input: { channel: string; hashKey?: string; nowSeconds?: number },
): Promise<boolean> {
    return !("retryAfterSeconds" in await consumeStoreChannelBucket(db, { ...input, nowSeconds: input.nowSeconds ?? currentUnixSeconds() }));
}

function consumeStoreChannelBucket(db: Database, input: { channel: string; hashKey?: string; nowSeconds: number }) {
    return consumeRateLimitBucket(db, {
        scope: "identifier",
        subject: storeChannelSubject(input.channel),
        ...OTP_STORE_CHANNEL_RATE_LIMIT,
        hashKey: input.hashKey,
        nowSeconds: input.nowSeconds,
    });
}

export interface OtpStoreChannelGate {
    /** True when the ceiling is full and the contact is not a proven account's: deliver nothing. */
    heldBack: boolean;
    /** Seconds until the channel's hour reopens (0 while it is open). */
    retryAfterSeconds: number;
}

/**
 * The one gate every code the store sends passes: sign-in, track your order
 * and payment recovery. The code is counted against the store's hourly
 * channel ceiling atomically before `persist` stores it, so a burst cannot
 * pass the ceiling through any of them, and the count is given back when
 * `persist` refuses (the resend cooldown), so only codes that go out count.
 * Over the ceiling, a sign-in code is held back unless its contact is a
 * proven account's (`isProvenContact`). A code bound to an order (Track your
 * order, payment recovery) passes no `isProvenContact` and is never held
 * back: it goes only to a contact saved on the order, the per-order and
 * per-network limits bound it, and a sign-in flood must not stop a buyer
 * from paying for an order. It still counts while the hour has room.
 */
export async function gateOtpStoreChannelSend<T>(
    db: Database,
    input: {
        channel: string;
        hashKey?: string;
        nowSeconds?: number;
        isProvenContact?: () => Promise<boolean>;
    },
    persist: (gate: OtpStoreChannelGate) => Promise<T>,
): Promise<T> {
    const nowSeconds = input.nowSeconds ?? currentUnixSeconds();
    const counted = await consumeStoreChannelBucket(db, { channel: input.channel, hashKey: input.hashKey, nowSeconds });
    const full = "retryAfterSeconds" in counted;
    const heldBack = full && input.isProvenContact !== undefined && !(await input.isProvenContact());
    if (full) console.warn("[customer-auth] The store's hourly code ceiling was reached", { channel: input.channel, heldBack });
    try {
        return await persist({ heldBack, retryAfterSeconds: full ? counted.retryAfterSeconds : 0 });
    } catch (error) {
        if (!full) await refundOtpStoreChannelSend(db, { channel: input.channel, hashKey: input.hashKey, nowSeconds });
        throw error;
    }
}

/** Gives back one counted code that did not go out, in the same window only. */
export async function refundOtpStoreChannelSend(
    db: Database,
    input: { channel: string; hashKey?: string; nowSeconds?: number },
): Promise<void> {
    const nowSeconds = input.nowSeconds ?? currentUnixSeconds();
    const key = await buildCustomerAuthOtpRateLimitKey("identifier", storeChannelSubject(input.channel), input.hashKey);
    await db
        .update(customerAuthOtpRateLimits)
        .set({ attempts: sql`${customerAuthOtpRateLimits.attempts} - 1`, updatedAt: nowSeconds })
        .where(and(
            eq(customerAuthOtpRateLimits.key, key),
            gt(customerAuthOtpRateLimits.windowExpiresAt, nowSeconds),
            gt(customerAuthOtpRateLimits.attempts, 0),
        ));
}

/**
 * Newsletter signups (Customers & marketing) share the hashed D1 buckets
 * under their own subjects: a contact gets at most 5 signups an hour (each
 * may send a confirmation e-mail), an address 20 per 10 minutes (CGNAT puts
 * many Bangladeshi buyers behind one address).
 */
export const NEWSLETTER_CONTACT_RATE_LIMIT = { attempts: 5, windowSeconds: 60 * 60 } as const;
export const NEWSLETTER_IP_RATE_LIMIT = { attempts: 20, windowSeconds: 10 * 60 } as const;

export async function enforceNewsletterSignupRateLimits(
    db: Database,
    input: { ip: string; contacts: string[]; hashKey?: string; nowSeconds?: number },
): Promise<void> {
    const nowSeconds = input.nowSeconds ?? currentUnixSeconds();
    const ip = input.ip.trim() || "unknown";
    const flood = await consumeRateLimitBucket(db, {
        scope: "ip", subject: `newsletter|${ip}`, ...NEWSLETTER_IP_RATE_LIMIT, hashKey: input.hashKey, nowSeconds,
    });
    if ("retryAfterSeconds" in flood) throw new RateLimitError("Too many signups.", flood.retryAfterSeconds);
    for (const contact of [...new Set(input.contacts.map((value) => value.trim().toLowerCase()).filter(Boolean))]) {
        const bucket = await consumeRateLimitBucket(db, {
            scope: "identifier", subject: `newsletter|${contact}`, ...NEWSLETTER_CONTACT_RATE_LIMIT, hashKey: input.hashKey, nowSeconds,
        });
        if ("retryAfterSeconds" in bucket) throw new RateLimitError("Too many signups.", bucket.retryAfterSeconds);
    }
}

/**
 * Counts one use of a bucket, in one statement whether the bucket is new, over
 * or running, so neither the answer's work nor its time tells who used it
 * before. A full bucket writes nothing and answers its wait.
 */
async function consumeRateLimitBucket(
    db: Database,
    input: {
        scope: "ip" | "identifier";
        subject: string;
        attempts: number;
        windowSeconds: number;
        hashKey?: string;
        nowSeconds: number;
    },
): Promise<{ attempts: number } | { retryAfterSeconds: number }> {
    const { nowSeconds } = input;
    const key = await buildCustomerAuthOtpRateLimitKey(input.scope, input.subject, input.hashKey);
    const windowExpiresAt = nowSeconds + input.windowSeconds;
    const { attempts, windowExpiresAt: storedExpiry } = customerAuthOtpRateLimits;

    const [counted] = await db
        .insert(customerAuthOtpRateLimits)
        .values({ key, scope: input.scope, attempts: 1, windowExpiresAt, createdAt: nowSeconds, updatedAt: nowSeconds })
        .onConflictDoUpdate({
            target: customerAuthOtpRateLimits.key,
            set: {
                attempts: sql`case when ${storedExpiry} > ${nowSeconds} then ${attempts} + 1 else 1 end`,
                windowExpiresAt: sql`case when ${storedExpiry} > ${nowSeconds} then ${storedExpiry} else ${windowExpiresAt} end`,
                updatedAt: nowSeconds,
            },
            where: or(lte(storedExpiry, nowSeconds), lt(attempts, input.attempts)),
        })
        .returning({ attempts });
    if (counted) return counted;

    const row = await db
        .select({ windowExpiresAt: storedExpiry })
        .from(customerAuthOtpRateLimits)
        .where(eq(customerAuthOtpRateLimits.key, key))
        .get();
    return { retryAfterSeconds: Math.max(1, (row?.windowExpiresAt ?? windowExpiresAt) - nowSeconds) };
}

export async function cleanupExpiredCustomerAuthOtpRateLimits(
    db: Database,
    nowSeconds = currentUnixSeconds(),
    options: { limit?: number } = {},
): Promise<CleanupExpiredCustomerAuthOtpRateLimitsResult> {
    const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
    return sweepExpiredRows(db, customerAuthOtpRateLimits, customerAuthOtpRateLimits.key, lte(customerAuthOtpRateLimits.windowExpiresAt, nowSeconds), limit);
}

async function buildCustomerAuthOtpRateLimitKey(
    scope: "ip" | "identifier",
    identifier: string,
    hashKey: string | undefined,
): Promise<string> {
    const material = `${scope}:${identifier}`;
    const digest = hashKey?.trim()
        ? await rateLimitHmacSha256Hex(hashKey.trim(), `customer-auth-otp-rate-limit:${material}`)
        : await sha256Hex(`customer-auth-otp-rate-limit:${material}`);
    return `customer_auth_otp:${scope}:${digest}`;
}

function currentUnixSeconds(): number {
    return Math.floor(Date.now() / 1000);
}

