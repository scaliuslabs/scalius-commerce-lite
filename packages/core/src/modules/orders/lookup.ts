// Public "Track your order". The order number alone shows nothing (audit R2
// F5): with the last 4 digits of the phone saved on the order, or its email,
// it opens a status view (first name, items, totals, tracking; the API route
// rate-limits it per IP and per order). After a day's wrong contacts for one
// order (`ORDER_LOOKUP_MISS_LIMIT`, every address together) the contact check
// is closed for it and only a code opens it. Anything more is proven by a one-time
// code sent through a channel the merchant chose in Customer accounts to a
// contact SAVED on the order (never to what the visitor types). A correct
// code issues a private receipt proof, so the buyer lands on the normal
// receipt from any device.
import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { NotFoundError, RateLimitError, ValidationError } from "@scalius/core/errors";
import { toLatinDigits } from "@scalius/shared/phone-input";
import { parseOrderNumberSearch } from "@scalius/shared/order-utils";
import { ORDER_LOOKUP_CODE_ONLY_REASON, type CustomerAuthOtpChannel } from "@scalius/shared/customer-auth-policy";
import type { EmailRuntimeContext } from "../../integrations/email";
import type { AppProviders } from "../../integrations/provider-port";
import {
  BASE_RESEND_COOLDOWN_SECONDS,
  buildOtpDelivery,
  chooseOrderCodeChannel,
  countOrderLookupMiss,
  createAuthOtpDeliveryKey,
  deriveCustomerAuthOtpDeliveryCode,
  enforceOtpContactRateLimit,
  enforceOtpSenderRateLimits,
  gateOtpStoreChannelSend,
  orderLookupMissesFullQuery,
  orderLookupMissKey,
  type OtpDelivery,
} from "../customers";
import {
    consumeLatestOrderOtpChallenge,
    persistOrderOtpChallenge,
    requireOtpHashKey,
    requireRecoveryDeliveryEncryptionKey,
} from "./payment-recovery";
import { createOrderReceiptToken, recordOrderReceipt } from "../order-kernel";
import { otpHmacSha256Hex } from "../../utils/credential-encryption";

const ORDER_LOOKUP_PURPOSE = "order_lookup";
const ORDER_LOOKUP_KEY_PREFIX = "order_lookup:";
/** For a right and a wrong contact alike once the order takes codes only. */
const CODE_IF_RIGHT_MESSAGE = "If the order number and contact are right, we sent a code to the contact on the order.";
/** One answer for every miss, so a number that doesn't exist looks like any other. */
export const ORDER_LOOKUP_NOT_FOUND_MESSAGE = "We couldn't find an order with that number and contact. Check them and try again.";

/**
 * The order a buyer names: "#1001", "1001" or the internal id. Returns null
 * for text that cannot be an order reference.
 */
export function orderReferenceCondition(reference: string): SQL | null {
    const id = toLatinDigits(reference ?? "").trim().replace(/^#\s*/, "");
    if (!/^[A-Za-z0-9]{4,32}$/.test(id)) return null;
    const orderNumber = parseOrderNumberSearch(reference ?? "");
    if (orderNumber !== null) return eq(orders.orderNumber, orderNumber);
    return or(eq(orders.id, id), eq(orders.id, id.toUpperCase()))!;
}

/**
 * The key a per-order rate limit counts under. It follows exactly how
 * `orderReferenceCondition` resolves the text, so every spelling of one order
 * ("1001", "#1001", "01001", "000001001", Bengali digits) shares one counter,
 * and an id keys by the id. Unresolvable text still gets a key, so a reference
 * that matches no order consumes its limit like any other.
 */
export function orderReferenceKey(reference: string): string {
    const orderNumber = parseOrderNumberSearch(reference ?? "");
    if (orderNumber !== null) return `n:${orderNumber}`;
    return toLatinDigits(reference ?? "").trim().replace(/^#\s*/, "").toUpperCase();
}

export interface SendOrderLookupOtpInput {
    reference: string;
    /** The last 4 digits of the order's phone, or its email: the number alone sends nothing. */
    contact: string;
    /** The merchant-chosen channel the buyer picked; the first available one otherwise. */
    channel?: CustomerAuthOtpChannel;
    ip: string;
    emailEnv?: EmailRuntimeContext["env"];
    encryptionKey?: string;
    credentialEncryptionKey?: string;
    /** The app providers a saved SMS or email choice may name. */
    appProviders?: AppProviders;
}

export interface SendOrderLookupOtpResult {
    message: string;
    /** Masked contact the code went to ("01•••••678" or "b•••@example.com"); null when the answer does not say whether one went out. */
    destination: string | null;
    channel: CustomerAuthOtpChannel | null;
    resendAfterSeconds: number;
    otpDelivery: OtpDelivery | null;
    challengeKey?: string;
    deliveryKey?: string;
    /**
     * The order takes codes only: the answer is the same for a right and a
     * wrong contact, and the caller runs this after it is sent, so its time
     * is the same too. The code to send, or null when nothing goes out.
     */
    afterAnswer?: () => Promise<OtpDelivery | null>;
}

export interface VerifyOrderLookupOtpResult {
    orderId: string;
    receiptToken: string;
    expiresAt: number;
}

function parseLookupReference(reference: string): { condition: SQL; referenceKey: string } {
    const condition = orderReferenceCondition(reference);
    if (!condition) throw new ValidationError("Enter your order number, for example #1001.");
    return { condition, referenceKey: orderReferenceKey(reference) };
}

function digitsOf(value: string | null | undefined): string {
    return toLatinDigits(value ?? "").replace(/\D/g, "");
}

/**
 * Whether what a visitor typed with the order number is a contact saved on
 * the order: an email (any case) or the last 4 digits of its phone or
 * WhatsApp number (a longer number counts by its last 4 digits). An order
 * placed without a phone (`NO_PHONE`) has no digits to match.
 */
export function orderLookupContactMatches(
    order: { customerPhone: string | null; customerEmail: string | null; customerWhatsapp: string | null },
    contact: string,
): boolean {
    const typed = toLatinDigits(contact ?? "").trim();
    if (typed.length === 0 || typed.length > 254) return false;
    if (typed.includes("@")) {
        const email = order.customerEmail?.trim().toLowerCase();
        return Boolean(email) && email === typed.toLowerCase();
    }
    if (/[^\d\s()+.-]/.test(typed)) return false;
    const digits = digitsOf(typed);
    if (digits.length < 4 || digits.length > 15) return false;
    const last4 = digits.slice(-4);
    return [order.customerPhone, order.customerWhatsapp].some((phone) => {
        const saved = digitsOf(phone);
        return saved.length >= 4 && saved.slice(-4) === last4;
    });
}

type LookupOrder = NonNullable<Awaited<ReturnType<typeof findOrderByReference>>>;

/**
 * The order a reference names when the contact is one saved on it (null for a
 * miss of either), and, when its day of wrong contacts is full, the seconds
 * left of it. One round trip, the same for every reference.
 */
async function readLookup(db: Database, input: { reference: string; contact: string; hashKey?: string; nowSeconds: number }): Promise<{ order: LookupOrder | null; codeOnlyFor: number | null }> {
    const missKey = await orderLookupMissKey(orderReferenceKey(input.reference), input.hashKey);
    const [found, full] = await db.batch([
        orderByReferenceQuery(db, orderReferenceCondition(input.reference) ?? sql`1 = 0`),
        orderLookupMissesFullQuery(db, missKey, input.nowSeconds),
    ]);
    const order = found[0] ?? null;
    return {
        order: order && orderLookupContactMatches(order, input.contact) ? order : null,
        codeOnlyFor: full[0] ? Math.max(1, full[0].endsAt - input.nowSeconds) : null,
    };
}

function codeOnly(waitSeconds: number): RateLimitError {
    return new RateLimitError("Too many wrong tries for this order. Open it with a code sent to the contact on it.", waitSeconds, ORDER_LOOKUP_CODE_ONLY_REASON);
}

/** Counts a miss and names it: a wrong contact looks like a wrong number. */
async function lookupMissed(db: Database, input: { reference: string; hashKey?: string; nowSeconds: number }): Promise<never> {
    const waitSeconds = await countOrderLookupMiss(db, { referenceKey: orderReferenceKey(input.reference), hashKey: input.hashKey, nowSeconds: input.nowSeconds });
    throw waitSeconds === null ? new NotFoundError(ORDER_LOOKUP_NOT_FOUND_MESSAGE) : codeOnly(waitSeconds);
}

/**
 * The order a visitor names by its number and a contact saved on it. A miss
 * counts against the order's day, whatever the address; a full day refuses a
 * right contact too, before saying anything, and only a code opens the order.
 *
 * @throws {NotFoundError} for a miss of either
 * @throws {RateLimitError} with reason `order_lookup_code_only` once the day is full
 */
export async function findOrderByReferenceAndContact(
    db: Database,
    input: { reference: string; contact: string; encryptionKey?: string },
): Promise<LookupOrder> {
    const lookup = { reference: input.reference, contact: input.contact, hashKey: input.encryptionKey, nowSeconds: Math.floor(Date.now() / 1000) };
    const { order, codeOnlyFor } = await readLookup(db, lookup);
    if (codeOnlyFor !== null) throw codeOnly(codeOnlyFor);
    return order ?? await lookupMissed(db, lookup);
}

function orderByReferenceQuery(db: Database, condition: SQL) {
    return db
        .select({
            id: orders.id,
            customerPhone: orders.customerPhone,
            customerEmail: orders.customerEmail,
            customerWhatsapp: orders.customerWhatsapp,
        })
        .from(orders)
        .where(and(condition, isNull(orders.deletedAt)))
        .limit(1);
}

/** The order a reference names, with the contacts codes may go to. Null when none. */
export async function findOrderByReference(db: Database, reference: string) {
    const condition = orderReferenceCondition(reference);
    if (!condition) return null;
    return await orderByReferenceQuery(db, condition).get() ?? null;
}

async function buildLookupChallengeKey(orderId: string, channel: CustomerAuthOtpChannel, target: string, encryptionKey?: string) {
    return `${ORDER_LOOKUP_KEY_PREFIX}${await otpHmacSha256Hex(
        requireOtpHashKey(encryptionKey),
        `order-lookup-challenge:${orderId}:${channel}:${target.trim().toLowerCase()}`,
    )}`;
}

/**
 * Sends a code to a contact saved on the order, for a visitor who typed one
 * (the last 4 digits of its phone, or its email). A miss counts against the
 * order's day like any other. Once the day is full this stays open for the
 * buyer, but no longer says whether the contact was right: one answer for
 * every order and contact, and the code goes out after it (`afterAnswer`).
 */
export async function sendOrderLookupOtp(
    db: Database,
    input: SendOrderLookupOtpInput,
): Promise<SendOrderLookupOtpResult> {
    const { referenceKey } = parseLookupReference(input.reference);
    const deliveryEncryptionKey = requireRecoveryDeliveryEncryptionKey(input.credentialEncryptionKey);
    await enforceOtpSenderRateLimits(db, {
        ip: input.ip,
        identifiers: [`lookup-order:${referenceKey}`],
        hashKey: input.encryptionKey,
    });
    const lookup = { reference: input.reference, contact: input.contact, hashKey: input.encryptionKey, nowSeconds: Math.floor(Date.now() / 1000) };
    const { order, codeOnlyFor } = await readLookup(db, lookup);
    if (codeOnlyFor !== null) {
        return {
            message: CODE_IF_RIGHT_MESSAGE,
            destination: null,
            channel: null,
            resendAfterSeconds: BASE_RESEND_COOLDOWN_SECONDS,
            otpDelivery: null,
            afterAnswer: async () => order ? (await sendCodeToOrder(db, order, input, deliveryEncryptionKey)).otpDelivery : null,
        };
    }
    return sendCodeToOrder(db, order ?? await lookupMissed(db, lookup), input, deliveryEncryptionKey);
}

/** The code goes to the saved contact, never to anything the visitor typed. */
async function sendCodeToOrder(
    db: Database,
    order: LookupOrder,
    input: SendOrderLookupOtpInput,
    deliveryEncryptionKey: string,
): Promise<SendOrderLookupOtpResult> {
    // Counted once the visitor proved a contact on the order: a stranger's requests never use it up.
    const allowance = await enforceOtpContactRateLimit(db, { identifiers: [`lookup-order:${order.id}`], hashKey: input.encryptionKey });
    const { channel, method, target, destination } = await chooseOrderCodeChannel(db, order, input);

    const nowSeconds = Math.floor(Date.now() / 1000);
    const deliveryKey = createAuthOtpDeliveryKey();
    const challengeKey = await buildLookupChallengeKey(order.id, channel, target, input.encryptionKey);
    const code = await deriveCustomerAuthOtpDeliveryCode({ otpKey: challengeKey, deliveryKey, encryptionKey: input.encryptionKey });
    // The code counts against the store's channel ceiling but is never held
    // back by it: it goes to the order's saved contact only.
    const challenge = await gateOtpStoreChannelSend(db, {
        channel,
        hashKey: input.encryptionKey,
    }, async ({ retryAfterSeconds }) => ({ ceilingFull: retryAfterSeconds > 0, ...await persistOrderOtpChallenge(db, {
        challengeKey,
        orderId: order.id,
        method,
        channel,
        identifier: target,
        deliveryTarget: target,
        code,
        deliveryKey,
        encryptionKey: input.encryptionKey,
        deliveryEncryptionKey,
        nowSeconds,
        resendCooldownSeconds: allowance.resendCooldownSeconds,
    }) }));

    return {
        message: `We sent a code to ${destination}.`,
        destination,
        channel,
        resendAfterSeconds: Math.max(0, challenge.resendAvailableAt - nowSeconds),
        otpDelivery: buildOtpDelivery({
            channel,
            purpose: ORDER_LOOKUP_PURPOSE,
            challengeKey,
            deliveryKey,
            replaces: challenge.replaces,
            ceilingFull: challenge.ceilingFull,
        }),
        challengeKey,
        deliveryKey,
    };
}

export async function verifyOrderLookupOtp(
    db: Database,
    input: { reference: string; code: string; encryptionKey?: string },
): Promise<VerifyOrderLookupOtpResult> {
    const { condition } = parseLookupReference(input.reference);
    const code = input.code?.trim() ?? "";
    if (!/^\d{4,12}$/.test(code)) throw new ValidationError("Enter the 6-digit code.");

    const nowSeconds = Math.floor(Date.now() / 1000);
    const orderId = await consumeLatestOrderOtpChallenge(db, {
        order: condition,
        keyPrefix: ORDER_LOOKUP_KEY_PREFIX,
        code,
        encryptionKey: input.encryptionKey,
        nowSeconds,
    });

    const receiptToken = createOrderReceiptToken();
    const receipt = await recordOrderReceipt(db, {
        orderId,
        token: receiptToken,
        source: ORDER_LOOKUP_PURPOSE,
        nowSeconds,
    });
    return { orderId, receiptToken, expiresAt: receipt.expiresAt };
}
