// OTP delivery. A sign-in code is the one message a person is staring at a
// screen for, so it is sent in the request that asked for it (otp-sender.ts),
// with short inline retries: a code expires in five minutes, and the buyer can
// ask for a new one. The delivery carries opaque challenge/delivery references
// only; the target, the name, the channel and the expiry are read from the
// D1 challenge row and the code is derived at send time. The delivery receipt
// (`auth_otp_delivery_receipts`) is claimed once per attempt, so a code is
// sent at most once per accepted attempt; its terminal states (`accepted`,
// `skipped`, or `failed` after the last inline attempt) are what the
// dashboard's delivery log shows.

import type { getDb } from "@scalius/database/client";
import {
  customerAuthOtpChallenges,
  orderPaymentRecoveryChallenges,
  orders,
} from "@scalius/database/schema";
import { and, eq } from "drizzle-orm";
import {
  buyerMessageScope,
  composeAuthOtpMessage,
  blockDetailsOf,
  sendCodeEmail,
  readStoreIdentity,
  markNotificationProviderBlocked,
  notificationProviderPause,
  resumeNotificationProvider,
  sendChannelBlockedNotice,
  sendCodeTemplateRefusedNotice,
} from "@scalius/core/modules/notifications";
import { mayHaveGone, noSender, sendFailureOf, SENDER_NOT_SET_UP } from "@scalius/core/integrations/provider-port";
import { ProviderError, type MessageSent } from "@scalius/shared/plugins/providers";
import { getActiveSmsProvider, getSmsProviderReadiness } from "@scalius/core/integrations/sms";
import { isWhatsAppTemplateRefusal } from "@scalius/core/integrations/whatsapp";
import { resolveWhatsAppSender } from "@scalius/core/integrations/whatsapp-sender";
import {
  codeDidNotGo,
  codeWentOut,
  deriveCustomerAuthOtpDeliveryCode,
  claimAuthOtpDeliveryReceipt,
  createAuthOtpDeliveryTarget,
  createAuthOtpProviderClientReference,
  getAuthOtpDeliveryRetryDelaySeconds,
  markAuthOtpDeliveryReceiptAccepted,
  markAuthOtpDeliveryReceiptFailed,
  markAuthOtpDeliveryReceiptSkipped,
  otpDeliveryOwner,
  type AuthOtpDeliveryChannel,
  type OtpDelivery,
} from "@scalius/core/modules/customers";
import { readStoredCredentialStrict } from "@scalius/core/utils/credential-encryption";
import { withScopedReads } from "@scalius/core/settings-store";
import { retryIdempotentWrite, wait as waitFor } from "@scalius/core/utils/transient-d1";
import { backgroundAppProviders } from "../plugins/providers/app-providers";
import { getCredentialEncryptionKey } from "../utils/encryption-key";

/** Attempts one request makes: the first at once, then after each receipt's short backoff (2 s, 6 s). */
const OTP_INLINE_ATTEMPTS = 3;

/** What became of a code: a sender took it, it surely did not go, or nobody can tell. */
export type CodeFate = "sent" | "refused" | "unsure";

/**
 * Sends one code, and settles which code the buyer holds by what became of it:
 * the one sent before is replaced only once this one went out (`codeWentOut`),
 * and stands again when it did not.
 */
export async function deliverAuthOtpWithRetries(
  delivery: OtpDelivery,
  db: ReturnType<typeof getDb>,
  env: Env,
  ctx: ExecutionContext,
  wait: (ms: number) => Promise<void> = waitFor,
): Promise<CodeFate> {
  for (let attempt = 1; ; attempt += 1) {
    const outcome = await deliverAuthOtp(delivery, db, env, ctx);
    if (outcome.status === "retry" && attempt < OTP_INLINE_ATTEMPTS) {
      await wait(outcome.retryAfterSeconds * 1_000);
      continue;
    }
    if (outcome.status === "sent") await retryIdempotentWrite(() => codeWentOut(db, delivery));
    const fate = outcome.status === "retry" ? "refused" : outcome.status;
    if (fate === "refused") await retryIdempotentWrite(() => codeDidNotGo(db, delivery, getCredentialEncryptionKey(env as unknown as Record<string, unknown>)));
    return fate;
  }
}

type AuthOtpAttemptOutcome =
  | { status: CodeFate }
  | { status: "retry"; retryAfterSeconds: number };

/** What one send needs, read from the challenge row (never from the delivery reference). */
type ResolvedAuthOtp = {
  purpose: string;
  challengeKey: string;
  deliveryKey: string;
  method: "email" | "phone";
  channel: AuthOtpDeliveryChannel;
  identifier: string;
  name: string;
  /** Order codes name their order ("view order #1057"). */
  orderNumber: number | null;
  otpExpiresAt: number | null;
  /** The presence the code speaks for: the buyer's request's, else its order's (`buyerMessageScope`). */
  presence: string | null;
  /** A phone change's new number, masked (its code and notice name it). */
  maskedPhone: string | null;
};

type AuthOtpDeliveryChallengeRow = {
  deliveryTargetEncrypted: string | null;
  deliveryNameEncrypted: string | null;
  method: "email" | "phone";
  channel: AuthOtpDeliveryChannel;
  expiresAt: number;
  orderNumber?: number | null;
  orderPresence?: string | null;
};

async function resolveAuthOtp(
  delivery: OtpDelivery,
  db: ReturnType<typeof getDb>,
  env: Env,
): Promise<{ resolved: ResolvedAuthOtp; resolutionError?: ProviderError }> {
  const unresolved: ResolvedAuthOtp = {
    purpose: delivery.purpose,
    challengeKey: delivery.challengeKey,
    deliveryKey: delivery.deliveryKey,
    method: delivery.channel === "email" ? "email" : "phone",
    channel: delivery.channel,
    identifier: `unresolved:${delivery.deliveryKey}`,
    name: "",
    orderNumber: null,
    otpExpiresAt: null,
    presence: delivery.presence ?? null,
    maskedPhone: delivery.maskedPhone ?? null,
  };

  const row = await selectAuthOtpDeliveryChallengeRow(db, delivery);
  if (!row) {
    return {
      resolved: unresolved,
      resolutionError: new ProviderError("declined", "missing_delivery_target", { code: "missing_delivery_target" }),
    };
  }

  const fromRow = { ...unresolved, method: row.method, channel: row.channel, otpExpiresAt: row.expiresAt };
  const credentialKey = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
  // Track-order lookups share the payment-recovery challenge table.
  const table = delivery.purpose === "order_payment_recovery" || delivery.purpose === "order_lookup"
    ? "order_payment_recovery_challenges"
    : "customer_auth_otp_challenges";
  const target = await readStoredCredentialStrict(
    row.deliveryTargetEncrypted, credentialKey, "OTP delivery target",
    otpDeliveryOwner(table, delivery.challengeKey, "delivery_target_encrypted"),
  );
  if (target.error || !target.value.trim()) {
    const code = target.error ? "delivery_target_decrypt_failed" : "missing_delivery_target";
    return { resolved: fromRow, resolutionError: new ProviderError("declined", code, { code }) };
  }

  const name = await readStoredCredentialStrict(
    row.deliveryNameEncrypted, credentialKey, "OTP delivery name",
    otpDeliveryOwner(table, delivery.challengeKey, "delivery_name_encrypted"),
  );
  return {
    resolved: {
      ...fromRow,
      identifier: target.value.trim(),
      // A missing or unreadable name only drops the name from the greeting.
      name: name.error ? "" : name.value.trim(),
      orderNumber: row.orderNumber ?? null,
      presence: delivery.presence ?? row.orderPresence ?? null,
    },
  };
}

async function selectAuthOtpDeliveryChallengeRow(
  db: ReturnType<typeof getDb>,
  input: { purpose: string; challengeKey: string; deliveryKey: string },
): Promise<AuthOtpDeliveryChallengeRow | null> {
  // Track-order lookups share the payment-recovery challenge table.
  if (input.purpose === "order_payment_recovery" || input.purpose === "order_lookup") {
    const row = await db.select({
      deliveryTargetEncrypted: orderPaymentRecoveryChallenges.deliveryTargetEncrypted,
      deliveryNameEncrypted: orderPaymentRecoveryChallenges.deliveryNameEncrypted,
      method: orderPaymentRecoveryChallenges.method,
      channel: orderPaymentRecoveryChallenges.channel,
      expiresAt: orderPaymentRecoveryChallenges.expiresAt,
      orderNumber: orders.orderNumber,
      orderPresence: orders.presence,
    })
      .from(orderPaymentRecoveryChallenges)
      .leftJoin(orders, eq(orders.id, orderPaymentRecoveryChallenges.orderId))
      .where(and(
        eq(orderPaymentRecoveryChallenges.challengeKey, input.challengeKey),
        eq(orderPaymentRecoveryChallenges.deliveryKey, input.deliveryKey),
      ))
      .get();
    return row ?? null;
  }

  const row = await db.select({
    deliveryTargetEncrypted: customerAuthOtpChallenges.deliveryTargetEncrypted,
    deliveryNameEncrypted: customerAuthOtpChallenges.deliveryNameEncrypted,
    method: customerAuthOtpChallenges.method,
    channel: customerAuthOtpChallenges.channel,
    expiresAt: customerAuthOtpChallenges.expiresAt,
  })
    .from(customerAuthOtpChallenges)
    .where(and(
      eq(customerAuthOtpChallenges.otpKey, input.challengeKey),
      eq(customerAuthOtpChallenges.deliveryKey, input.deliveryKey),
    ))
    .get();
  return row ?? null;
}

/** A receipt another attempt holds, or one waiting longer than an inline retry would: leave it. */
const OTP_INLINE_MAX_WAIT_SECONDS = 10;

/**
 * One delivery attempt: claim the receipt, resolve the target, send, record.
 * Returns whether another inline attempt is worth making and when.
 */
export async function deliverAuthOtp(
  delivery: OtpDelivery,
  db: ReturnType<typeof getDb>,
  env: Env,
  ctx: ExecutionContext,
): Promise<AuthOtpAttemptOutcome> {
  const { resolved, resolutionError } = await resolveAuthOtp(delivery, db, env);
  const target = await createAuthOtpDeliveryTarget({
    encryptionKey: getCredentialEncryptionKey(env as unknown as Record<string, unknown>),
    deliveryKey: resolved.deliveryKey,
    purpose: resolved.purpose,
    method: resolved.method,
    channel: resolved.channel,
    provider: resolved.channel,
    identifier: resolved.identifier,
    otpExpiresAt: resolved.otpExpiresAt,
  });
  const claim = await claimAuthOtpDeliveryReceipt(db, target);

  if (!claim.claimed) {
    if (claim.reason === "busy" && (claim.retryAfterSeconds ?? Infinity) <= OTP_INLINE_MAX_WAIT_SECONDS) {
      return { status: "retry", retryAfterSeconds: claim.retryAfterSeconds! };
    }
    console.log(`[otp] Skipped delivery ${target.deliveryKey}: ${claim.reason}`);
    return { status: claim.reason === "accepted" ? "sent" : claim.reason === "busy" ? "unsure" : "refused" };
  }

  let provider: string = target.provider;
  try {
    if (resolutionError) throw resolutionError;

    if (target.otpExpiresAt && target.otpExpiresAt <= Math.floor(Date.now() / 1000)) {
      await markAuthOtpDeliveryReceiptSkipped(db, claim.receipt, "otp_expired", {
        provider: target.provider,
        providerStatus: "otp_expired",
      });
      console.log(`[otp] Skipped expired delivery ${target.deliveryKey}`);
      return { status: "refused" };
    }

    const code = await deriveCustomerAuthOtpDeliveryCode({
      otpKey: resolved.challengeKey,
      deliveryKey: resolved.deliveryKey,
      encryptionKey: getCredentialEncryptionKey(env as unknown as Record<string, unknown>),
    });
    // One attempt reads each provider's block once.
    const scoped = withScopedReads(db);
    const sender = await codeSender(resolved, code, target, scoped, env, ctx);
    provider = sender.provider;
    if ("missing" in sender) throw sender.missing;
    const blocks = blocksOf(target.channel, provider);
    for (const name of blocks) {
      const block = await notificationProviderPause(scoped, { channel: target.channel, provider: name });
      if (block) throw new ProviderError("declined", `${PAUSED}: ${block.reason}`, { code: PAUSED });
    }
    const sent = await sender.send();
    console.log(`[otp] Sent ${target.channel} code delivery=${target.deliveryKey} recipientHashPrefix=${target.identifierHash.slice(0, 12)}`);
    await resumeAuthOtpProvider(scoped, target.channel, blocks);
    await retryIdempotentWrite(() => markAuthOtpDeliveryReceiptAccepted(db, claim.receipt, {
      provider: sent.provider ?? provider,
      providerMessageId: sent.providerRef,
      providerStatus: sent.rawStatus ?? "accepted",
    })).catch((markError: unknown) => {
      // The provider took the code but the receipt could not say so: it stays
      // claimed until its lease ends, so no further attempt sends it again.
      console.error(`[otp] Delivery ${target.deliveryKey} sent, receipt not marked:`, markError instanceof Error ? markError.name : "error");
    });
    return { status: "sent" };
  } catch (error) {
    const failure = sendFailureOf(error);
    const result = { provider, providerStatus: failure.message };
    // A time from which its sender takes it is too late for somebody who waits.
    if (failure.category === "retryable" && !failure.uncertain && !blockDetailsOf(failure).until) {
      await markAuthOtpDeliveryReceiptFailed(db, claim.receipt, failure, result).catch((markError: unknown) => {
        console.error("[otp] Failed to mark delivery receipt failure:", markError instanceof Error ? markError.name : "error");
      });
      return { status: "retry", retryAfterSeconds: getAuthOtpDeliveryRetryDelaySeconds(claim.receipt.attempts) };
    }
    // An email's sender was paused where it refused (`sendCodeEmail`).
    if (target.channel !== "email" && failure.category === "misconfigured" && failure.code !== SENDER_NOT_SET_UP) {
      await blockAuthOtpProvider(db, env, { channel: target.channel, provider, reason: failure.message, ...blockDetailsOf(failure) });
    }
    // Every code fails the same way, and order messages use another template: staff are told, the channel goes on.
    if (isWhatsAppTemplateRefusal(failure.code)) {
      await sendCodeTemplateRefusedNotice(db, env).catch((noticeError: unknown) => {
        console.error("[otp] Staff notice of the refused code template failed:", noticeError instanceof Error ? noticeError.name : "error");
      });
    }
    await retryIdempotentWrite(() => markAuthOtpDeliveryReceiptSkipped(db, claim.receipt, failure.message, result));
    // The code of the failure alone: its words can carry a provider's echo of the recipient.
    console.warn(`[otp] Skipped delivery ${target.deliveryKey}: ${failure.code}`);
    return { status: mayHaveGone(failure) ? "unsure" : "refused" };
  }
}

/** The code of a sign-in code refused because its channel is paused. */
const PAUSED = "provider_blocked_until_settings_save";

/** The names a channel's pause may stand under: the SMS app's own, or the channel's. An email keeps to its sender's in `sendCodeEmail`. */
const blocksOf = (channel: AuthOtpDeliveryChannel, provider: string) => (channel === "email" ? [] : channel === "sms" ? [...new Set([provider, "sms"])] : [provider]);

/** The sender of one code: its name (what a pause is kept under), and the send or why there is none. */
type CodeSender = { provider: string } & ({ send(): Promise<MessageSent & { provider?: string }> } | { missing: ProviderError });

async function codeSender(
  payload: ResolvedAuthOtp,
  code: string,
  target: { deliveryKey: string; channel: AuthOtpDeliveryChannel; identifierHash: string },
  db: ReturnType<typeof getDb>,
  env: Env,
  ctx: ExecutionContext,
): Promise<CodeSender> {
  const encryptionKey = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
  // An app sender runs on a detached context: background work has no request.
  const appProviders = backgroundAppProviders(env, db, ctx, encryptionKey);
  if (payload.channel === "whatsapp") {
    const sender = await resolveWhatsAppSender(db, { encryptionKey, appProviders });
    if (!sender.ready) return { provider: sender.provider, missing: noSender(sender.reason, sender.unreadableKey) };
    return {
      provider: sender.provider,
      send: () => sender.sendTemplate({
        to: payload.identifier,
        templateName: sender.authTemplateName,
        languageCode: sender.authTemplateLanguage,
        // Meta refuses a sign-in code that is not in the body and in the button.
        bodyParameters: [code],
        buttonParameter: code,
        idempotencyKey: createAuthOtpProviderClientReference(target),
      }),
    };
  }

  const store = await readOtpStoreIdentity(db);
  // The language of the page the buyer asked from, through the one fallback chain.
  const message = composeAuthOtpMessage({ ...store, ...buyerMessageScope(store, payload.presence) }, {
    purpose: payload.purpose,
    code,
    name: payload.name,
    orderNumber: payload.orderNumber,
    maskedPhone: payload.maskedPhone,
  });
  if (payload.channel === "email") {
    return {
      provider: "email",
      send: () => sendCodeEmail(db, {
        startedBy: "visitor",
        to: payload.identifier,
        subject: message.subject,
        html: message.html,
        text: message.text,
        fromName: message.fromName,
        idempotencyKey: target.deliveryKey,
      }, { env: env as unknown as Record<string, unknown>, encryptionKey, appProviders }),
    };
  }
  const sms = await getActiveSmsProvider(db, encryptionKey, appProviders);
  if (!sms) {
    const { activeProvider, unreadableKey } = await getSmsProviderReadiness(db, encryptionKey, appProviders);
    return { provider: activeProvider ?? "sms", missing: noSender("No SMS provider is set up.", unreadableKey) };
  }
  return {
    provider: sms.id,
    // Already E.164 from customers.phone.
    send: () => sms.send({ to: payload.identifier, text: message.sms, idempotencyKey: createAuthOtpProviderClientReference(target) }, {}),
  };
}

/**
 * The store name and language the code is sent in. A code expires in minutes,
 * so a failed settings read sends it unbranded in English instead of waiting.
 */
async function readOtpStoreIdentity(db: ReturnType<typeof getDb>) {
  try {
    return await readStoreIdentity(db);
  } catch (error) {
    console.warn(
      "[otp] Store identity unavailable; sending unbranded:",
      error instanceof Error ? error.name : "error",
    );
    return { name: null, logoUrl: null, language: "en" as const, reader: { language: "en", region: null } };
  }
}

/** A trial code the provider took ends the pause it was sent through. Best effort. */
async function resumeAuthOtpProvider(db: ReturnType<typeof getDb>, channel: AuthOtpDeliveryChannel, blocks: readonly string[]): Promise<void> {
  try {
    for (const provider of blocks) await resumeNotificationProvider(db, { channel, provider });
  } catch (error) {
    console.error(`[otp] Failed to end the ${channel} block:`, error instanceof Error ? error.name : "error");
  }
}

/** The provider refused the store's own account: the channel pauses and staff are told. Best effort. */
async function blockAuthOtpProvider(
  db: ReturnType<typeof getDb>,
  env: Env,
  block: { channel: AuthOtpDeliveryChannel; provider: string; reason: string },
): Promise<void> {
  await markNotificationProviderBlocked(db, block).then(() => sendChannelBlockedNotice(db, env, block)).catch((error: unknown) => {
    console.error(
      `[otp] Failed to block OTP ${block.channel}/${block.provider} provider after setup failure:`,
      error instanceof Error ? error.name : "error",
    );
  });
}
