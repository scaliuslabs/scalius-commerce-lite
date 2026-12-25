// The SMS and email ports. Every send port (sms, email, messaging, push)
// names the recipient `to`, the plain text `text` and the per-message key
// `idempotencyKey`. A `send` answers only when the provider took the message;
// a message that did not go is a thrown `ProviderError`, as in every port:
// - `declined`: this one message (its recipient or its text); final;
// - `misconfigured`: the store's own account, key, sender, balance or quota:
//   the channel pauses and its messages wait until it works again;
// - `retryable`: nothing went; the platform sends it again;
// - `retryable` with `uncertain`: it may have gone; sent again only when the
//   provider declares `dedupesOnIdempotencyKey` and the message has a key.
// Any other throw, a timeout or an invalid answer counts as the last.

import { z } from "zod";
import { providerIdempotencyKeySchema, providerRefSchema } from "./common";

const rawStatus = z.string().max(300);

/** The one rule an app built before 2.0.0 breaks, said where its author sees it. */
export const SEND_ANSWER_RULE = "a send answers { providerRef?, rawStatus? } once the provider took the message; throw a ProviderError when it did not go";
const onlyWhenTaken = { error: (issue: { code?: string }) => (issue.code === "unrecognized_keys" ? SEND_ANSWER_RULE : undefined) };

/** What a send answers: the provider took the message. */
export const messageSentShape = {
  providerRef: providerRefSchema.optional(),
  /** The provider's own word for it. */
  rawStatus: rawStatus.optional(),
};
export const messageSentSchema = z.strictObject(messageSentShape, onlyWhenTaken);
export type MessageSent = z.infer<typeof messageSentSchema>;
/** `messageSentSchema` with a port's own fields. */
export const messageSentWith = <T extends z.ZodRawShape>(shape: T) => z.strictObject({ ...messageSentShape, ...shape }, onlyWhenTaken);

export const smsSendInputSchema = z.object({
  /** E.164 (`+8801XXXXXXXXX`). */
  to: z.string().min(4).max(20),
  /** Plain text. */
  text: z.string().min(1).max(2000),
  /** Deterministic per message: never send twice for one key. */
  idempotencyKey: providerIdempotencyKeySchema.optional(),
}).strict();
export type SmsSendInput = z.infer<typeof smsSendInputSchema>;

export const emailSendInputSchema = z.object({
  to: z.string().min(3).max(320),
  subject: z.string().min(1).max(998),
  html: z.string().max(1024 * 1024),
  text: z.string().max(1024 * 1024).optional(),
  /** The sender address; the store's verified sender when absent. */
  from: z.string().max(320).optional(),
  fromName: z.string().max(200).optional(),
  /** Only the list headers marketing mail needs (`List-Unsubscribe`, `List-Unsubscribe-Post`), each optional. */
  headers: z.partialRecord(z.enum(["List-Unsubscribe", "List-Unsubscribe-Post"]), z.string().max(2000)).optional(),
  /** Deterministic per message: never send twice for one key. */
  idempotencyKey: providerIdempotencyKeySchema.optional(),
}).strict();
export type EmailSendInput = z.infer<typeof emailSendInputSchema>;

export const messageStatusInputSchema = z.object({ providerRef: providerRefSchema }).strict();
export const messageStatusSchema = z.object({
  status: z.enum(["queued", "sent", "delivered", "failed", "unknown"]),
  rawStatus: rawStatus.optional(),
}).strict();
export type MessageStatus = z.infer<typeof messageStatusSchema>;

export const SMS_PORT = {
  send: { input: smsSendInputSchema, output: messageSentSchema },
  deliveryStatus: { input: messageStatusInputSchema, output: messageStatusSchema },
} as const;

export const EMAIL_PORT = {
  send: { input: emailSendInputSchema, output: messageSentSchema },
  deliveryStatus: { input: messageStatusInputSchema, output: messageStatusSchema },
} as const;
