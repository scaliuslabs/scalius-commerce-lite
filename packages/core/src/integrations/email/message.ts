// src/integrations/email/message.ts
// What every email sender is given and how each says that a message did not
// go. A sender is a plain function of its own keys and one finished message:
// it reads no database and no store setting, so it can be used and tried
// anywhere (`index.ts` writes the message, `senders.ts` picks the sender).

import type { MessagePurpose, EmailStarter } from "@scalius/shared/message-purposes";
import { ProviderError, type MessageSent, type ProviderErrorCategory } from "@scalius/shared/plugins/providers";
import { isAppText, type AppWords } from "@scalius/shared/plugins/reader-text";

/** One finished email. */
export interface EmailMessage {
  purpose: MessagePurpose;
  startedBy: EmailStarter;
  to: string;
  /** `name` is safe in any header (`headerName`). */
  from: { email: string; name?: string };
  /** Where an answer goes: the store's own contact address. */
  replyTo?: string;
  subject: string;
  html: string;
  text?: string;
  /** Only the list headers of marketing mail (`safeEmailHeaders`). */
  headers?: Record<string, string>;
  /** The same for every try of one message. */
  idempotencyKey?: string;
}

/** Sends one message and answers once it was taken; throws an `EmailFailure` when it was not. */
export type SendEmailWith<Settings> = (settings: Settings, message: EmailMessage) => Promise<MessageSent>;
/** Asks a service whether these keys may send from this address, and sends nothing; throws the `EmailFailure`. `trial`: whether the account may write only to addresses it has proved; absent where the service does not say. */
export type CheckEmailSender<Settings> = (settings: Settings, from: string) => Promise<{ trial?: boolean }>;

/** What can go wrong with the merchant's sender: what becomes of the message, and the words of logs and receipts. */
const PROBLEMS = {
  key: ["misconfigured", "The email service does not accept the saved key."],
  /** The key is known and may not send. */
  rights: ["misconfigured", "The saved key may not send email."],
  /** The address or its domain is not proved with the service, or not this account's. */
  sender: ["misconfigured", "The email service does not send from this sender address."],
  /** The service stopped the account. */
  account: ["misconfigured", "The email service has stopped this account."],
  /** The day's or month's emails are used up: everything but a code waits until it opens again. */
  limit: ["misconfigured", "The email service takes no more messages for now."],
  /** The account writes only to addresses it has proved; those still work. */
  trial: ["declined", "The email account may write only to addresses it has proved."],
  recipient: ["declined", "The email service refused the recipient's address."],
  message: ["declined", "The email service refused this message."],
  /** Too much just now, of the account or of one reader: this message is tried again, and only it. */
  busy: ["retryable", "The email service is busy and did not take the message."],
  unreachable: ["retryable", "The email service could not be reached."],
  unconfirmed: ["retryable", "The email service did not confirm the message."],
  // Only a mail server of the merchant's own (smtp.ts):
  /** This runtime opens no TCP sockets (Node, a test). */
  unavailable: ["misconfigured", "A mail server can't be used where this store runs."],
  /** The server's name or the sender address is not one a mail server takes. */
  name: ["misconfigured", "The mail server's name or the sender address is not valid."],
  insecure: ["misconfigured", "The mail server offers no secure connection under this name."],
  refused: ["misconfigured", "The mail server does not take mail from this store."],
  no_login: ["misconfigured", "The mail server offers no way to sign in with a password."],
  app_password: ["misconfigured", "The mail server asks for an app password."],
} as const satisfies Record<string, readonly [ProviderErrorCategory, string]>;
export type EmailProblem = keyof typeof PROBLEMS;
export const EMAIL_PROBLEMS = Object.keys(PROBLEMS) as [EmailProblem, ...EmailProblem[]];

export interface EmailRefusal {
  /** When the sender takes messages again, where it says so: every one after a used-up `limit`, this one alone when it is `busy`. */
  until?: Date;
  /** Its own line for the merchant: words alone, in one language or several. */
  line?: AppWords;
}

export const isSenderLine = (line: unknown): line is AppWords => isAppText(line) && (typeof line === "string" || !("values" in line));

/** A message no sender took, and why; its `code` is `email_<problem>`. */
export class EmailFailure extends ProviderError {
  constructor(readonly problem: EmailProblem, detail?: string | null, readonly refusal: EmailRefusal = {}) {
    const [category, words] = PROBLEMS[problem];
    super(category, detail ? `${words} (${detail})` : words, { code: `email_${problem}`, uncertain: problem === "unconfirmed" });
  }
}

const ALLOWED_EMAIL_HEADERS = new Set(["List-Unsubscribe", "List-Unsubscribe-Post"]);

/** The allowed headers with header-safe values (no line breaks), or undefined when none. */
export function safeEmailHeaders(headers: Readonly<Record<string, string | undefined>> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const safe = Object.entries(headers)
    .filter((entry): entry is [string, string] => {
      const [name, value] = entry;
      return ALLOWED_EMAIL_HEADERS.has(name) && typeof value === "string" && value.length > 0 && value.length <= 2000 && !/[\r\n]/.test(value);
    });
  return safe.length > 0 ? Object.fromEntries(safe) : undefined;
}

/** A display name without quotes, angle brackets or line breaks, at most 78 letters: safe in every header. */
export const headerName = (name: string | undefined): string | undefined =>
  [...(name ?? "").replace(/["<>\\\p{Cc}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim()].slice(0, 78).join("").trim() || undefined;

export const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

/** RFC 2047: one encoded word is at most 75 characters, 12 of them its frame. */
const ENCODED_WORD_BYTES = 45;

/** Header text: as it is when it is short ASCII, else encoded words that never cut a letter's bytes, with `fold` between them. */
export function headerText(text: string, fold = "\r\n "): string {
  const line = text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
  if (/^[\x20-\x7e]{0,200}$/.test(line) && !line.includes("=?")) return line;
  const words: string[] = [];
  let word: number[] = [];
  const end = () => words.push(`=?UTF-8?B?${btoa(String.fromCharCode(...word))}?=`);
  for (const letter of line) {
    const bytes = new TextEncoder().encode(letter);
    if (word.length + bytes.length > ENCODED_WORD_BYTES) {
      end();
      word = [];
    }
    word.push(...bytes);
  }
  end();
  return words.join(fold);
}

/** `"River Loom" <orders@shop.test>`, any other name as encoded words. */
export function headerAddress({ email, name }: EmailMessage["from"], fold?: string): string {
  if (!name) return email;
  const text = headerText(name, fold);
  return `${text.startsWith("=?") ? text : `"${text}"`} <${email}>`;
}
