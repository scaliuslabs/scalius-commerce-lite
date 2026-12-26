// bKash (the Bangladesh pack's `bkash` feature): bKash Tokenized Checkout V2
// without agreement, as a hosted payment provider, built only on the public
// plugin contract.
//
// - payments.ts: a bKash payment per checkout attempt, executed once on the
//   buyer's return, and only when bKash says the buyer finished it.
// - refunds.ts: bKash's refund API, sent at most once per idempotency key and
//   looked up in bKash's own list when an answer is lost.
// - client.ts, token.ts, words.ts: the calls, the shared token within bKash's
//   two sign-ins an hour, and bKash's error codes in words.
//
// No webhook: bKash's notice (IPN) tells only of completed payments, and one
// of these completes only when this app executes it. README.md says what a
// webhook would need.

import { definePaymentProvider, ProviderError } from "@scalius/plugin-sdk";
import { BKASH_HOSTS, BUYER_RUN_MS, createBkashClient } from "./client";
import { createSession, queryPayment, verifyReturn } from "./payments";
import { refund, refundStatus } from "./refunds";

export { BKASH_HOSTS };

/** Object types (the pack's `objects`). */
export const BKASH_OBJECTS = {
  // bKash's paymentId → the attempt it pays; a retried session is found by its attempt.
  "bkash_payments": {
    name: "bKash payments",
    fields: [{ key: "attempt_hash", name: "Attempt hash", type: "single_line_text" as const }, { key: "data", name: "Payment", type: "json" as const }],
    indexes: ["attempt_hash"],
  },
  // Hashed idempotency key → the refund sent; one bKash refund settles one Scalius refund.
  "bkash_refunds": {
    name: "bKash refunds",
    fields: [{ key: "refund_trx_id", name: "Refund transaction", type: "single_line_text" as const }, { key: "data", name: "Refund", type: "json" as const }],
    unique: ["refund_trx_id"],
  },
};

/** The fields of the bKash setup sheet (`group: "bkash"`). */
export const BKASH_SETTINGS = [
  {
    key: "bkash_environment",
    label: "Environment",
    type: "select" as const,
    default: "sandbox",
    options: [
      { value: "sandbox", label: "Sandbox (test payments)" },
      { value: "live", label: "Live" },
    ],
    group: "bkash" as const,
    help: "Sandbox uses bKash's test system and test wallets. Switch to Live together with your live credentials.",
  },
  { key: "bkash_app_key", label: "App key", type: "text" as const, maxLength: 200, group: "bkash" as const, help: "From the bKash payment gateway (PGW) credentials bKash sent you." },
  { key: "bkash_app_secret", label: "App secret", type: "secret" as const, group: "bkash" as const },
  { key: "bkash_username", label: "Username", type: "text" as const, maxLength: 200, group: "bkash" as const },
  { key: "bkash_password", label: "Password", type: "secret" as const, group: "bkash" as const },
];

/** The payment provider declaration (`providers.payment[]`). */
export const BKASH_PROVIDER = {
  id: "bkash",
  name: "bKash",
  // The checkout mark: the logo cropped to its art.
  icon: "assets/bkash.svg",
  checkoutName: "bKash",
  flow: "hosted" as const,
  chargeCurrencies: ["BDT"],
  // No amountLimits: bKash sets per-transaction limits per merchant account and wallet type; it refuses
  // an amount outside them when the payment is created, and checkout reports that as declined.
  operations: ["verifyReturn" as const, "queryPayment" as const, "refund" as const, "refundStatus" as const, "testConnection" as const],
  settings: ["bkash_environment", "bkash_app_key", "bkash_app_secret", "bkash_username", "bkash_password"],
  environmentSetting: "bkash_environment",
  pageOpensOnce: true,
};

/** A payment id no payment has: bKash answers for it only with working keys. */
const NO_PAYMENT = "TR0000ConnectionTest";

export const bkashProviders = {
  bkash: definePaymentProvider({
    createSession,
    verifyReturn,
    queryPayment,
    refund,
    refundStatus,

    verifyWebhook: () => ({
      status: "ignored",
      reason: "bKash payments are confirmed on the buyer's return and by asking bKash.",
    }),

    async testConnection(_input, ctx) {
      try {
        const client = createBkashClient(ctx, BUYER_RUN_MS);
        const reply = await client.post("query/payment", { paymentId: NO_PAYMENT });
        if (!reply.ok && (reply.rejection.error.category === "misconfigured" || reply.rejection.code === "503")) throw reply.rejection.error;
        return client.environment === "live"
          ? { ok: true, message: { en: "Connected to bKash (Live).", bn: "বিকাশের সাথে সংযুক্ত (লাইভ)।" } }
          : { ok: true, message: { en: "Connected to bKash's sandbox.", bn: "বিকাশের স্যান্ডবক্সের সাথে সংযুক্ত।" } };
      } catch (error) {
        // ProviderError messages are merchant-safe by construction: never a credential or a raw answer.
        // Busy or silent is no answer about the keys: that stays thrown.
        if (error instanceof ProviderError && error.category !== "retryable") return { ok: false, message: error.text };
        throw error;
      }
    },
  }),
};
