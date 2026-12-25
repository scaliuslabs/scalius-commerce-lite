import { sweepExpiredRows } from "../../utils/sweep-expired-rows";
import { and, desc, eq, gt, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { startsWithText } from "../../utils/text-match";
import type { Database } from "@scalius/database/client";
import {
    orderPaymentRecoveryChallenges,
    orders,
} from "@scalius/database/schema";
import { RateLimitError, ServiceUnavailableError, ValidationError } from "@scalius/core/errors";
import { CODE_MAX_ATTEMPTS, CODE_RECENTLY_SENT_REASON, type CustomerAuthOtpChannel } from "@scalius/shared/customer-auth-policy";
import { toLatinDigits } from "@scalius/shared/phone-input";
import type { EmailRuntimeContext } from "../../integrations/email";
import type { AppProviders } from "../../integrations/provider-port";
import {
  buildOtpDelivery,
  chooseOrderCodeChannel,
  codeRefused,
  createAuthOtpDeliveryKey,
  deriveCustomerAuthOtpDeliveryCode,
  enforceOtpSendRateLimits,
  gateOtpStoreChannelSend,
  maskOtpIdentifier,
  otpDeliveryOwner,
  type OtpDelivery,
} from "../customers";
import { createOrderPaymentRecoveryLink, previewOrderPaymentRecoveryLink } from "./admin/recovery-link";
import { encryptCredential, otpHmacSha256Hex, type CredentialOwner } from "../../utils/credential-encryption";

const ORDER_PAYMENT_RECOVERY_PURPOSE = "order_payment_recovery";
const OTP_TTL_SECONDS = 5 * 60;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const GENERIC_RECOVERY_MESSAGE = "If this order still needs an online payment, we've sent a code to the phone number or email saved on it.";

type RecoveryMethod = "email" | "phone";

export interface SendOrderPaymentRecoveryOtpInput {
    orderId: string;
    channel?: CustomerAuthOtpChannel;
    ip: string;
    emailEnv?: EmailRuntimeContext["env"];
    encryptionKey?: string;
    credentialEncryptionKey?: string;
    /** The app providers a saved SMS or email choice may name. */
    appProviders?: AppProviders;
}

export interface SendOrderPaymentRecoveryOtpResult {
    queued: boolean;
    message: string;
    channel?: CustomerAuthOtpChannel;
    method?: RecoveryMethod;
    /** Masked contact the code went to ("01•••••678"). */
    destination?: string;
    /** Short number shown to the buyer ("#1001"), once a code was sent. */
    orderNumber?: number | null;
    resendAfterSeconds?: number;
    otpDelivery?: OtpDelivery;
    challengeKey?: string;
    deliveryKey?: string;
}

export interface VerifyOrderPaymentRecoveryOtpInput {
    orderId: string;
    code: string;
    encryptionKey?: string;
}

export interface VerifyOrderPaymentRecoveryOtpResult {
    orderId: string;
    receiptToken: string;
    expiresAt: number;
    gateway: string;
    paymentType: "full" | "deposit" | "balance" | null;
    depositAmount: number | null;
    redirectParams: {
        payment: string;
        result: "failed";
        paymentType?: string;
        depositAmount?: number;
    };
}

export interface CleanupExpiredOrderPaymentRecoveryChallengesResult {
    scanned: number;
    deleted: number;
    limit: number;
    hasMore: boolean;
}

type RecoveryOrderContact = {
    id: string;
    orderNumber: number | null;
    customerName: string | null;
    customerPhone: string | null;
    customerEmail: string | null;
    customerWhatsapp: string | null;
};

export async function sendOrderPaymentRecoveryOtp(
    db: Database,
    input: SendOrderPaymentRecoveryOtpInput,
): Promise<SendOrderPaymentRecoveryOtpResult> {
    const orderId = input.orderId.trim();
    if (!orderId) {
        return { queued: false, message: GENERIC_RECOVERY_MESSAGE };
    }

    const order = await getRecoveryOrderContact(db, orderId);
    if (!order) {
        return { queued: false, message: GENERIC_RECOVERY_MESSAGE };
    }

    try {
        await previewOrderPaymentRecoveryLink(db, orderId);
    } catch {
        return { queued: false, message: GENERIC_RECOVERY_MESSAGE };
    }

    const { channel, method, target, destination } = await chooseOrderCodeChannel(db, order, input);
    const deliveryEncryptionKey = requireRecoveryDeliveryEncryptionKey(input.credentialEncryptionKey);
    const allowance = await enforceOtpSendRateLimits(db, {
        ip: input.ip,
        identifiers: [`order:${orderId}`],
        hashKey: input.encryptionKey,
    });

    const nowSeconds = currentUnixSeconds();
    const deliveryKey = createAuthOtpDeliveryKey();
    const challengeKey = await buildRecoveryChallengeKey({
        orderId,
        channel,
        identifier: target,
        encryptionKey: input.encryptionKey,
    });
    const code = await deriveCustomerAuthOtpDeliveryCode({
        otpKey: challengeKey,
        deliveryKey,
        encryptionKey: input.encryptionKey,
    });
    // The code counts against the store's channel ceiling but is never held
    // back by it: it goes to the order's saved contact only.
    const challenge = await gateOtpStoreChannelSend(db, {
        channel,
        hashKey: input.encryptionKey,
    }, () => persistOrderOtpChallenge(db, {
        challengeKey,
        orderId,
        method,
        channel,
        identifier: target,
        deliveryTarget: target,
        deliveryName: order.customerName?.trim() || undefined,
        code,
        deliveryKey,
        encryptionKey: input.encryptionKey,
        deliveryEncryptionKey,
        nowSeconds,
        resendCooldownSeconds: allowance.resendCooldownSeconds,
    }));

    return {
        queued: true,
        message: `We sent a code to ${destination}.`,
        channel,
        method,
        destination,
        orderNumber: order.orderNumber,
        resendAfterSeconds: Math.max(0, challenge.resendAvailableAt - nowSeconds),
        otpDelivery: buildOtpDelivery({
            channel,
            purpose: ORDER_PAYMENT_RECOVERY_PURPOSE,
            challengeKey: challenge.challengeKey,
            deliveryKey,
        }),
        challengeKey: challenge.challengeKey,
        deliveryKey,
    };
}

export async function verifyOrderPaymentRecoveryOtp(
    db: Database,
    input: VerifyOrderPaymentRecoveryOtpInput,
): Promise<VerifyOrderPaymentRecoveryOtpResult> {
    const orderId = input.orderId.trim();
    const code = input.code.trim();
    if (!orderId || !/^\d{4,12}$/.test(code)) {
        throw new ValidationError("Enter the 6-digit code.");
    }
    // The code first: what the order still needs is said only to who holds it.
    const nowSeconds = currentUnixSeconds();
    await consumeLatestOrderOtpChallenge(db, { order: eq(orders.id, orderId), keyPrefix: RECOVERY_KEY_PREFIX, code, encryptionKey: input.encryptionKey, nowSeconds });

    const recovery = await createOrderPaymentRecoveryLink(db, orderId, {
        nowSeconds,
        source: "guest_payment_recovery",
    });

    return {
        orderId: recovery.orderId,
        receiptToken: recovery.receiptToken,
        expiresAt: recovery.expiresAt,
        gateway: recovery.gateway,
        paymentType: recovery.paymentType,
        depositAmount: recovery.depositAmount,
        redirectParams: {
            payment: recovery.gateway,
            result: "failed",
            ...(recovery.paymentType ? { paymentType: recovery.paymentType } : {}),
            ...(typeof recovery.depositAmount === "number" ? { depositAmount: recovery.depositAmount } : {}),
        },
    };
}

/**
 * Checks a code against the latest challenge of one kind (payment recovery or
 * order lookup) of the order `order` names, uses it up and returns the
 * order's id. A wrong code counts; the last allowed one locks the challenge.
 * No such order, no code sent, and a wrong, used, locked or expired code are
 * one answer from the same two statements (`codeRefused`).
 */
export async function consumeLatestOrderOtpChallenge(
    db: Database,
    input: { order: SQL; keyPrefix: string; code: string; encryptionKey?: string; nowSeconds: number },
): Promise<string> {
    const { attempts, maxAttempts, status, consumedAt } = orderPaymentRecoveryChallenges;
    const challenge = await db
        .select({ key: orderPaymentRecoveryChallenges.challengeKey, orderId: orderPaymentRecoveryChallenges.orderId })
        .from(orderPaymentRecoveryChallenges)
        .innerJoin(orders, eq(orders.id, orderPaymentRecoveryChallenges.orderId))
        .where(and(
            input.order,
            isNull(orders.deletedAt),
            startsWithText(orderPaymentRecoveryChallenges.challengeKey, input.keyPrefix),
        ))
        .orderBy(desc(orderPaymentRecoveryChallenges.updatedAt))
        .limit(1)
        .get();
    // Without a challenge the same work runs against a key no challenge has.
    const challengeKey = challenge?.key ?? `${input.keyPrefix}none`;
    const codeHash = await hashRecoveryOtpCode(input.code, challengeKey, input.encryptionKey);
    const right = sql`${orderPaymentRecoveryChallenges.codeHash} = ${codeHash}`;
    const [checked] = await db.update(orderPaymentRecoveryChallenges)
        .set({
            status: sql`case when ${right} then 'consumed' when ${attempts} + 1 >= ${maxAttempts} then 'locked' else ${status} end`,
            attempts: sql`${attempts} + 1`,
            consumedAt: sql`case when ${right} then ${input.nowSeconds} else ${consumedAt} end`,
            updatedAt: input.nowSeconds,
        })
        .where(and(
            eq(orderPaymentRecoveryChallenges.challengeKey, challengeKey),
            eq(orderPaymentRecoveryChallenges.status, "pending"),
            gt(orderPaymentRecoveryChallenges.expiresAt, input.nowSeconds),
            sql`${attempts} < ${maxAttempts}`,
        ))
        .returning({ codeHash: orderPaymentRecoveryChallenges.codeHash });
    if (!challenge || checked?.codeHash !== codeHash) throw codeRefused();
    return challenge.orderId;
}

export async function cleanupExpiredOrderPaymentRecoveryChallenges(
    db: Database,
    nowSeconds = currentUnixSeconds(),
    options: { limit?: number } = {},
): Promise<CleanupExpiredOrderPaymentRecoveryChallengesResult> {
    const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
    const staleTerminalCutoff = nowSeconds - 60 * 60;
    const expired = or(
        lte(orderPaymentRecoveryChallenges.expiresAt, nowSeconds),
        and(
            ne(orderPaymentRecoveryChallenges.status, "pending"),
            lte(orderPaymentRecoveryChallenges.updatedAt, staleTerminalCutoff),
        ),
    );
    return sweepExpiredRows(db, orderPaymentRecoveryChallenges, orderPaymentRecoveryChallenges.challengeKey, expired, limit);
}

async function getRecoveryOrderContact(
    db: Database,
    orderId: string,
): Promise<RecoveryOrderContact | null> {
    return await db
        .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            customerName: orders.customerName,
            customerPhone: orders.customerPhone,
            customerEmail: orders.customerEmail,
            customerWhatsapp: orders.customerWhatsapp,
        })
        .from(orders)
        .where(eq(orders.id, orderId))
        .get() ?? null;
}

/** One pending code per challenge key (payment recovery or order lookup). */
export async function persistOrderOtpChallenge(
    db: Database,
    input: {
        orderId: string;
        challengeKey: string;
        method: RecoveryMethod;
        channel: CustomerAuthOtpChannel;
        identifier: string;
        deliveryTarget: string;
        deliveryName?: string;
        code: string;
        deliveryKey: string;
        encryptionKey?: string;
        deliveryEncryptionKey: string;
        nowSeconds: number;
        resendCooldownSeconds?: number;
    },
): Promise<{ challengeKey: string; identifierMasked: string; expiresAt: number; resendAvailableAt: number }> {
    const challengeKey = input.challengeKey;
    const identifierHash = await hashRecoveryIdentifier(input.identifier, input.encryptionKey);
    const codeHash = await hashRecoveryOtpCode(input.code, challengeKey, input.encryptionKey);
    const expiresAt = input.nowSeconds + OTP_TTL_SECONDS;
    const resendAvailableAt = input.nowSeconds + (input.resendCooldownSeconds ?? OTP_RESEND_COOLDOWN_SECONDS);
    const identifierMasked = maskOtpIdentifier(input.identifier);
    const deliveryTargetEncrypted = await encryptRecoveryDeliveryValue(
        input.deliveryTarget,
        input.deliveryEncryptionKey,
        "Payment recovery OTP delivery target",
        otpDeliveryOwner("order_payment_recovery_challenges", challengeKey, "delivery_target_encrypted"),
    );
    const deliveryNameEncrypted = await encryptRecoveryDeliveryValue(
        input.deliveryName,
        input.deliveryEncryptionKey,
        "Payment recovery OTP delivery name",
        otpDeliveryOwner("order_payment_recovery_challenges", challengeKey, "delivery_name_encrypted"),
    );

    const rows = await db.insert(orderPaymentRecoveryChallenges)
        .values({
            challengeKey,
            orderId: input.orderId,
            deliveryKey: input.deliveryKey,
            method: input.method,
            channel: input.channel,
            identifierHash,
            identifierMasked,
            deliveryTargetEncrypted,
            deliveryNameEncrypted,
            codeHash,
            status: "pending",
            attempts: 0,
            maxAttempts: CODE_MAX_ATTEMPTS,
            resendAvailableAt,
            expiresAt,
            consumedAt: null,
            createdAt: input.nowSeconds,
            updatedAt: input.nowSeconds,
        })
        .onConflictDoUpdate({
            target: orderPaymentRecoveryChallenges.challengeKey,
            set: {
                deliveryKey: input.deliveryKey,
                method: input.method,
                channel: input.channel,
                identifierHash,
                identifierMasked,
                deliveryTargetEncrypted,
                deliveryNameEncrypted,
                codeHash,
                status: "pending",
                attempts: 0,
                maxAttempts: CODE_MAX_ATTEMPTS,
                resendAvailableAt,
                expiresAt,
                consumedAt: null,
                updatedAt: input.nowSeconds,
            },
            where: or(
                lte(orderPaymentRecoveryChallenges.resendAvailableAt, input.nowSeconds),
                lte(orderPaymentRecoveryChallenges.expiresAt, input.nowSeconds),
                ne(orderPaymentRecoveryChallenges.status, "pending"),
            ),
        })
        .returning({
            challengeKey: orderPaymentRecoveryChallenges.challengeKey,
        });

    if (!rows[0]?.challengeKey) {
        const current = await db.select({ resendAvailableAt: orderPaymentRecoveryChallenges.resendAvailableAt })
            .from(orderPaymentRecoveryChallenges)
            .where(eq(orderPaymentRecoveryChallenges.challengeKey, challengeKey))
            .get();
        throw new RateLimitError(
            "A code was just sent. Please wait before asking for another.",
            Math.max(1, (current?.resendAvailableAt ?? resendAvailableAt) - input.nowSeconds),
            CODE_RECENTLY_SENT_REASON,
        );
    }

    return { challengeKey, identifierMasked, expiresAt, resendAvailableAt };
}

const RECOVERY_KEY_PREFIX = "order_payrec:";

async function buildRecoveryChallengeKey(input: {
    orderId: string;
    channel: CustomerAuthOtpChannel;
    identifier: string;
    encryptionKey?: string;
}): Promise<string> {
    return `${RECOVERY_KEY_PREFIX}${await otpHmacSha256Hex(
        requireOtpHashKey(input.encryptionKey),
        `order-payment-recovery-challenge:${input.orderId}:${input.channel}:${input.identifier.trim().toLowerCase()}`,
    )}`;
}

export async function hashRecoveryIdentifier(identifier: string, encryptionKey: string | undefined): Promise<string> {
    return otpHmacSha256Hex(
        requireOtpHashKey(encryptionKey),
        `order-payment-recovery-identifier:${identifier.trim().toLowerCase()}`,
    );
}

export async function hashRecoveryOtpCode(
    code: string,
    challengeKey: string,
    encryptionKey: string | undefined,
): Promise<string> {
    return otpHmacSha256Hex(
        requireOtpHashKey(encryptionKey),
        `order-payment-recovery-code:${challengeKey}:${toLatinDigits(code.trim())}`,
    );
}

export function requireOtpHashKey(encryptionKey: string | undefined): string {
    const key = encryptionKey?.trim();
    if (!key) {
        throw new ServiceUnavailableError("Order payment recovery signing key is not configured.");
    }
    return key;
}

export function requireRecoveryDeliveryEncryptionKey(encryptionKey: string | undefined): string {
    const key = encryptionKey?.trim();
    if (!key) {
        throw new ServiceUnavailableError("Payment recovery OTP delivery target encryption key is not configured.");
    }
    return key;
}

async function encryptRecoveryDeliveryValue(
    value: string | undefined,
    encryptionKey: string,
    label: string,
    owner: CredentialOwner,
): Promise<string | null> {
    const trimmed = value?.trim();
    if (!trimmed) return null;
    try {
        return await encryptCredential(trimmed, encryptionKey, owner);
    } catch {
        throw new ServiceUnavailableError(`${label} could not be encrypted.`);
    }
}

function currentUnixSeconds(): number {
    return Math.floor(Date.now() / 1000);
}
