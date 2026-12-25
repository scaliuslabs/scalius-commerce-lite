import { sweepExpiredRows } from "../../utils/sweep-expired-rows";
import { customerAuthOtpChallenges } from "@scalius/database/schema";
import { batchGuardedInteger, type Database } from "@scalius/database/client";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, gt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { RateLimitError, ServiceUnavailableError, ValidationError } from "@scalius/core/errors";
import { CODE_REFUSED_REASON } from "@scalius/shared/customer-auth-policy";
import { toLatinDigits } from "@scalius/shared/phone-input";
import { maskOtpIdentifier } from "./otp-delivery-receipts";
import { OTP_RESEND_COOLDOWN_REASON } from "./customer-auth-rate-limit";
import {
    encryptCredential,
    otpHmacSha256Hex,
    type CredentialOwner,
} from "../../utils/credential-encryption";

export type CustomerAuthOtpMethod = "email" | "phone";
export type CustomerAuthOtpChannel = "email" | "sms" | "whatsapp";

/** How long a proven code stays usable while a new buyer adds their name and phone. */
const ACCOUNT_DETAILS_WINDOW_SECONDS = 10 * 60;
/** Rechecking or rate-limit recovery must never make one code live indefinitely. */
const MAX_CHALLENGE_LIFETIME_SECONDS = 30 * 60;

function extendedChallengeExpiry(now: number, seconds: number): SQL<number> {
    const requested = now + Math.min(Math.max(seconds, 0), MAX_CHALLENGE_LIFETIME_SECONDS);
    const absolute = sql`${customerAuthOtpChallenges.createdAt} + ${MAX_CHALLENGE_LIFETIME_SECONDS}`;
    return sql`case when ${absolute} < ${requested} then ${absolute} else ${requested} end`;
}

/**
 * The one answer to every code that does not work (wrong, replaced, expired,
 * used, locked, never sent), for a sign-in and for an order alike: which of
 * them it was tells a stranger who signs in here and which orders exist.
 */
export function codeRefused(): ValidationError {
    return new ValidationError("That code isn't right or can't be used anymore. Check the latest code we sent, or send a new one.", { reason: CODE_REFUSED_REASON });
}

export interface PersistCustomerAuthOtpChallengeInput {
    otpKey: string;
    deliveryKey: string;
    method: CustomerAuthOtpMethod;
    channel: CustomerAuthOtpChannel;
    identifier: string;
    deliveryTarget: string;
    code: string;
    encryptionKey?: string;
    contactEncryptionKey?: string;
    ttlSeconds: number;
    resendCooldownSeconds: number;
    maxAttempts: number;
    /**
     * The code is held back (the store's hourly ceiling): only the resend
     * cooldown is written, through the same cooldown gate. An existing
     * challenge keeps its code, attempts and expiry, so a code already
     * delivered still works; a new row holds a code nobody receives.
     */
    holdBack?: boolean;
}

export interface PersistedCustomerAuthOtpChallenge {
    otpKey: string;
    deliveryKey: string;
    expiresAt: number;
    resendAvailableAt: number;
    /** Seconds until a resend, from the same clock reading the row was written with. */
    resendAfterSeconds: number;
}

export interface CheckCustomerAuthOtpCodeInput {
    otpKey: string;
    method: CustomerAuthOtpMethod;
    channel: CustomerAuthOtpChannel;
    identifier: string;
    code: string;
    encryptionKey?: string;
    /** False leaves the code's expiry as issued; otherwise a right code stays usable for the account details step. */
    extend?: boolean;
}

/** A code that was right: `spendCheckedOtpCode` uses it up with the writes it allows. */
export interface CheckedCustomerAuthOtpCode {
    otpKey: string;
    codeHash: string;
}

export interface CleanupExpiredCustomerAuthOtpChallengesResult {
    scanned: number;
    deleted: number;
    limit: number;
    hasMore: boolean;
}

export async function persistCustomerAuthOtpChallenge(
    db: Database,
    input: PersistCustomerAuthOtpChallengeInput,
): Promise<PersistedCustomerAuthOtpChallenge> {
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + Math.min(input.ttlSeconds, MAX_CHALLENGE_LIFETIME_SECONDS);
    const resendAvailableAt = now + input.resendCooldownSeconds;
    const codeHash = await hashOtpCode(input.code, input.otpKey, input.encryptionKey);
    const identifierHash = await hashCustomerAuthOtpIdentifier(input.identifier, input.encryptionKey);
    const identifierMasked = maskOtpIdentifier(input.identifier);
    const deliveryTargetEncrypted = await encryptPinnedContact(
        input.deliveryTarget,
        input.contactEncryptionKey,
        "Customer OTP delivery target",
        otpDeliveryOwner("customer_auth_otp_challenges", input.otpKey, "delivery_target_encrypted"),
    );

    const values = {
        otpKey: input.otpKey,
        deliveryKey: input.deliveryKey,
        method: input.method,
        channel: input.channel,
        identifierHash,
        identifierMasked,
        deliveryTargetEncrypted,
        deliveryNameEncrypted: null,
        codeHash,
        status: "pending" as const,
        attempts: 0,
        maxAttempts: input.maxAttempts,
        resendAvailableAt,
        expiresAt,
        consumedAt: null,
        createdAt: now,
        updatedAt: now,
    };

    const rows = await db.insert(customerAuthOtpChallenges)
        .values(values)
        .onConflictDoUpdate({
            target: customerAuthOtpChallenges.otpKey,
            set: input.holdBack ? { resendAvailableAt: values.resendAvailableAt, updatedAt: values.updatedAt } : {
                deliveryKey: values.deliveryKey,
                method: values.method,
                channel: values.channel,
                identifierHash: values.identifierHash,
                identifierMasked: values.identifierMasked,
                deliveryTargetEncrypted: values.deliveryTargetEncrypted,
                deliveryNameEncrypted: null,
                codeHash: values.codeHash,
                status: "pending",
                attempts: 0,
                maxAttempts: values.maxAttempts,
                resendAvailableAt: values.resendAvailableAt,
                expiresAt: values.expiresAt,
                consumedAt: null,
                createdAt: values.createdAt,
                updatedAt: values.updatedAt,
            },
            where: or(
                lte(customerAuthOtpChallenges.resendAvailableAt, now),
                lte(customerAuthOtpChallenges.expiresAt, now),
                ne(customerAuthOtpChallenges.status, "pending"),
            ),
        })
        .returning({
            otpKey: customerAuthOtpChallenges.otpKey,
            deliveryKey: customerAuthOtpChallenges.deliveryKey,
            expiresAt: customerAuthOtpChallenges.expiresAt,
            resendAvailableAt: customerAuthOtpChallenges.resendAvailableAt,
        });

    const row = rows[0];
    if (!row) {
        const current = await db.select({ resendAvailableAt: customerAuthOtpChallenges.resendAvailableAt })
            .from(customerAuthOtpChallenges)
            .where(eq(customerAuthOtpChallenges.otpKey, input.otpKey))
            .get();
        throw new RateLimitError(
            "A code was just sent. Please wait before asking for another.",
            Math.max(1, (current?.resendAvailableAt ?? resendAvailableAt) - now),
            OTP_RESEND_COOLDOWN_REASON,
        );
    }

    return { ...row, resendAfterSeconds: Math.max(0, row.resendAvailableAt - now) };
}

/** A challenge whose code can still be entered at `now`. */
function usableChallenge(otpKey: string, now: number): SQL {
    return and(
        eq(customerAuthOtpChallenges.otpKey, otpKey),
        eq(customerAuthOtpChallenges.status, "pending"),
        gt(customerAuthOtpChallenges.expiresAt, now),
        gt(sql`${customerAuthOtpChallenges.createdAt} + ${MAX_CHALLENGE_LIFETIME_SECONDS}`, now),
        sql`${customerAuthOtpChallenges.attempts} < ${customerAuthOtpChallenges.maxAttempts}`,
    )!;
}

/**
 * Checks a code without using it up. Always one statement: a right code keeps
 * its attempts, a wrong one counts (the last allowed one locks the challenge),
 * a dead or missing challenge matches no row; everything but a right code is
 * `codeRefused`.
 */
export async function checkCustomerAuthOtpCode(
    db: Database,
    input: CheckCustomerAuthOtpCodeInput,
): Promise<CheckedCustomerAuthOtpCode> {
    const now = Math.floor(Date.now() / 1000);
    const codeHash = await hashOtpCode(input.code, input.otpKey, input.encryptionKey);
    const identifierHash = await hashCustomerAuthOtpIdentifier(input.identifier, input.encryptionKey);
    const { attempts, maxAttempts, status, expiresAt } = customerAuthOtpChallenges;
    const right = sql`${customerAuthOtpChallenges.codeHash} = ${codeHash}`;
    const [checked] = await db.update(customerAuthOtpChallenges)
        .set({
            attempts: sql`case when ${right} then ${attempts} else ${attempts} + 1 end`,
            status: sql`case when ${right} or ${attempts} + 1 < ${maxAttempts} then ${status} else 'locked' end`,
            // A right code waits for the account details step; a plain check never extends it.
            ...(input.extend === false ? {} : {
                expiresAt: sql`case when ${right} then ${extendedChallengeExpiry(now, ACCOUNT_DETAILS_WINDOW_SECONDS)} else ${expiresAt} end`,
            }),
            updatedAt: now,
        })
        .where(and(
            usableChallenge(input.otpKey, now),
            eq(customerAuthOtpChallenges.method, input.method),
            eq(customerAuthOtpChallenges.channel, input.channel),
            eq(customerAuthOtpChallenges.identifierHash, identifierHash),
        ))
        .returning({ codeHash: customerAuthOtpChallenges.codeHash });
    if (checked?.codeHash !== codeHash) throw codeRefused();
    return { otpKey: input.otpKey, codeHash };
}

/** The batch's marker when a checked code was used, replaced or ended since. */
export const CHECKED_CODE_GONE = "CHECKED_CODE_GONE";

/**
 * Uses up a checked code inside the batch it allows: the whole batch fails
 * (`CHECKED_CODE_GONE`) unless the code still stands, so a code allows its
 * writes once, and a batch that fails for another reason leaves it usable.
 */
export function spendCheckedOtpCode(db: Database, checked: CheckedCustomerAuthOtpCode): BatchItem<"sqlite"> {
    const now = Math.floor(Date.now() / 1000);
    const { attempts, otpKey, codeHash } = customerAuthOtpChallenges;
    const stands = and(usableChallenge(checked.otpKey, now), eq(codeHash, checked.codeHash))!;
    return db.update(customerAuthOtpChallenges).set({
        status: "consumed",
        attempts: batchGuardedInteger(stands, sql`${attempts} + 1`, CHECKED_CODE_GONE),
        consumedAt: now,
        updatedAt: now,
    }).where(eq(otpKey, checked.otpKey)) as BatchItem<"sqlite">;
}

/** Keeps the latest pending code usable, at most 30 minutes from its issuance. */
export async function extendPendingCustomerAuthOtpChallenge(
    db: Database,
    otpKey: string,
    seconds: number,
): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await db.update(customerAuthOtpChallenges)
        .set({ expiresAt: extendedChallengeExpiry(now, seconds), updatedAt: now })
        .where(and(
            eq(customerAuthOtpChallenges.otpKey, otpKey),
            eq(customerAuthOtpChallenges.status, "pending"),
            gt(customerAuthOtpChallenges.expiresAt, now),
        ));
}

export async function cleanupExpiredCustomerAuthOtpChallenges(
    db: Database,
    nowSeconds = Math.floor(Date.now() / 1000),
    options: { limit?: number } = {},
): Promise<CleanupExpiredCustomerAuthOtpChallengesResult> {
    const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
    return sweepExpiredRows(db, customerAuthOtpChallenges, customerAuthOtpChallenges.otpKey, expiredCustomerAuthOtpChallenges(nowSeconds), limit);
}

/** A challenge the cleanup deletes: its code expired, or it ended an hour ago. */
export function expiredCustomerAuthOtpChallenges(nowSeconds: number): SQL {
    return or(
        lte(customerAuthOtpChallenges.expiresAt, nowSeconds),
        and(
            ne(customerAuthOtpChallenges.status, "pending"),
            lte(customerAuthOtpChallenges.updatedAt, nowSeconds - 60 * 60),
        ),
    )!;
}

async function hashOtpCode(code: string, otpKey: string, encryptionKey: string | undefined): Promise<string> {
    return otpHmacSha256Hex(requireOtpHashKey(encryptionKey), `${otpKey}:${toLatinDigits(code.trim())}`);
}

export async function buildCustomerAuthOtpStorageKey(
    channel: CustomerAuthOtpChannel,
    normalizedIdentifier: string,
    encryptionKey: string | undefined,
): Promise<string> {
    return `cust_otp:${channel}:${await hashCustomerAuthOtpIdentifier(normalizedIdentifier, encryptionKey)}`;
}

export async function hashCustomerAuthOtpIdentifier(identifier: string, encryptionKey: string | undefined): Promise<string> {
    return otpHmacSha256Hex(
        requireOtpHashKey(encryptionKey),
        `customer-auth-otp-identifier:${identifier.trim().toLowerCase()}`,
    );
}

function requireOtpHashKey(encryptionKey: string | undefined): string {
    const key = encryptionKey?.trim();
    if (!key) {
        throw new ServiceUnavailableError("Customer OTP signing key is not configured.");
    }
    return key;
}

/** Where a one-time code's contact is stored: it decrypts only on that challenge row and field. */
export function otpDeliveryOwner(
    table: "customer_auth_otp_challenges" | "order_payment_recovery_challenges",
    challengeKey: string,
    field: "delivery_target_encrypted" | "delivery_name_encrypted",
): CredentialOwner {
    return { table, row: challengeKey, field };
}

async function encryptPinnedContact(
    value: string | undefined,
    encryptionKey: string | undefined,
    label: string,
    owner: CredentialOwner,
): Promise<string | null> {
    const trimmed = value?.trim();
    if (!trimmed) return null;
    const key = requirePinnedContactEncryptionKey(encryptionKey, label);
    return encryptCredential(trimmed, key, owner);
}

function requirePinnedContactEncryptionKey(encryptionKey: string | undefined, label: string): string {
    const key = encryptionKey?.trim();
    if (!key) {
        throw new ServiceUnavailableError(`${label} encryption key is not configured.`);
    }
    return key;
}
