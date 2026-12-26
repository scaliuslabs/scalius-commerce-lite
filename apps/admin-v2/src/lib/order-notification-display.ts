import type { OvertakingFact } from "@scalius/core/modules/notifications/browser";
import type { OrderNotificationOutboxDto, OrderNotificationReceiptDto } from "./api-query-options/orders";

/** Why a customer message didn't go out, in words a merchant can act on. */
export type NotificationIssue =
  | "noEmail"
  | "noPhone"
  | "smsNotSetUp"
  | "whatsappNotSetUp"
  | "providerSetup"
  /** Meta's own refusals of a WhatsApp message (`META_ISSUES`). */
  | "waTemplateRefused"
  | "waTemplateValues"
  | "waTestNumber"
  | "waNotOnWhatsApp"
  | "waWindowClosed"
  | "stopped"
  | "noChannel"
  | "turnedOff"
  /** The channel was blocked until the message was out of date. */
  | "outdated"
  /** What it says stopped being true before it could go. */
  | `overtaken_${OvertakingFact}`
  /** It waits for an earlier message of the order. */
  | "afterEarlier"
  | "other";

/** Missing a recipient or a channel setup: sending again can't help. */
const UNSENDABLE_ISSUES = new Set<NotificationIssue>(["noEmail", "noPhone", "smsNotSetUp", "whatsappNotSetUp", "noChannel"]);
/** The store never set this channel up, so nothing was tried on it. */
const CHANNEL_NOT_SET_UP = new Set<NotificationIssue>(["smsNotSetUp", "whatsappNotSetUp"]);

/** It was right not to go: nothing failed, and sending it again would find the same. */
export const isOvertaken = (issue: NotificationIssue | null): boolean => issue?.startsWith("overtaken_") ?? false;

const SUCCESSFUL = new Set(["accepted", "delivered"]);

/** Meta's error codes a merchant can act on (WhatsApp Cloud API, "Error codes"); core records "Meta error <code>: …". */
const META_ISSUES: Record<string, NotificationIssue> = {
  132001: "waTemplateRefused", 132007: "waTemplateRefused", 132015: "waTemplateRefused", 132016: "waTemplateRefused",
  131008: "waTemplateValues", 132000: "waTemplateValues", 132012: "waTemplateValues", 132018: "waTemplateValues",
  131030: "waTestNumber",
  131026: "waNotOnWhatsApp",
  131047: "waWindowClosed",
};

/** Maps the recorded provider text or code to one merchant-facing reason. */
export function notificationIssue(value: string | null | undefined): NotificationIssue | null {
  const text = value?.trim().toLowerCase();
  if (!text) return null;
  // Turned off in Notifications: the fix is turning it on, not sending again.
  if (text.includes("notification_turned_off")) return "turnedOff";
  if (text === "held_too_long" || text === "no_longer_true") return "outdated";
  if (text.startsWith("overtaken:")) return text.replace(":", "_") as NotificationIssue;
  if (text.startsWith("waits its turn: ")) return "afterEarlier";
  // Waiting for a blocked channel (the outbox row's own word for it).
  if (text.startsWith("held: ")) return "providerSetup";
  if (text.startsWith("meta paused this message template")) return "waTemplateRefused";
  const meta = META_ISSUES[/^meta error (\d+)/.exec(text)?.[1] ?? ""];
  if (meta) return meta;
  if (text.includes("missing_email_recipient") || text.includes("missing email")) return "noEmail";
  if (/missing_(sms|whatsapp)_recipient|invalid_whatsapp_recipient|missing sms recipient/.test(text)) return "noPhone";
  if (text.includes("missing_sms_provider")) return "smsNotSetUp";
  if (text.includes("missing_whatsapp_credentials")) return "whatsappNotSetUp";
  if (/attempt_limit_reached|dlq_terminal/.test(text)) return "stopped";
  if (
    /provider_blocked_until_settings_save|credential|could not be decrypted|api key|invalid token|invalid_grant|service account|private key|unauthori[sz]ed|authorization required|authentication failed|forbidden|sender|balance|credit/.test(text)
    || /\b(?:http|status|code|error)[^0-9]*(?:401|402|403)\b/.test(text)
  ) {
    return "providerSetup";
  }
  return "other";
}

function receiptIssue(receipt: OrderNotificationReceiptDto): NotificationIssue | null {
  return SUCCESSFUL.has(receipt.status) ? null : notificationIssue(receipt.lastError ?? receipt.providerStatus);
}

/**
 * The customer's channels this message could actually use. Staff push devices
 * aren't the customer, and a channel the store never set up, or one with no
 * address for this customer, wasn't tried, so neither counts as a failure.
 */
function attemptedCustomerReceipts(receipts: readonly OrderNotificationReceiptDto[]): OrderNotificationReceiptDto[] {
  return receipts.filter((receipt) => {
    if (receipt.channel === "push") return false;
    const issue = receiptIssue(receipt);
    return !issue || !UNSENDABLE_ISSUES.has(issue);
  });
}

/** One status for the whole message, from what each channel it was sent on recorded. */
export function summarizeNotificationDelivery(
  outbox: Pick<OrderNotificationOutboxDto, "status" | "receipts">,
): string {
  const customerReceipts = outbox.receipts.filter((receipt) => receipt.channel !== "push");
  // "Sent" needs a delivery record: a message no customer channel took wasn't sent.
  if (customerReceipts.length === 0) return outbox.status === "sent" ? "skipped" : outbox.status;
  const attempted = attemptedCustomerReceipts(customerReceipts);
  // Nothing could be tried: no channel set up, or no address on any of them.
  if (attempted.length === 0) return "skipped";
  const statuses = attempted.map((receipt) => receipt.status);
  const all = (predicate: (status: string) => boolean) => statuses.every(predicate);
  const some = (...values: string[]) => statuses.some((status) => values.includes(status));
  if (all((status) => status === "delivered")) return "delivered";
  if (all((status) => SUCCESSFUL.has(status))) return "accepted";
  if (all((status) => status === "skipped")) return "skipped";
  if (all((status) => status === "failed")) return "failed";
  if (some("accepted", "delivered") && some("failed", "skipped")) return "partial";
  if (some("pending", "processing")) return "pending";
  if (some("failed")) return "failed";
  if (some("skipped")) return "skipped";
  return outbox.status;
}

export interface NotificationChannelLine {
  key: string;
  channel: string;
  status: string;
  /** Masked recipient, or null when several recipients share the line. */
  recipient: string | null;
  count: number;
  issue: NotificationIssue | null;
}

/**
 * One line per channel and outcome, e.g. "Email · r***@mail.com · Sent".
 * Staff push devices and channels the store never set up are left out.
 */
export function notificationChannelLines(receipts: readonly OrderNotificationReceiptDto[]): NotificationChannelLine[] {
  const lines = new Map<string, NotificationChannelLine>();
  for (const receipt of receipts) {
    if (receipt.channel === "push") continue;
    const issue = receiptIssue(receipt);
    if (issue && CHANNEL_NOT_SET_UP.has(issue)) continue;
    const key = [receipt.channel, receipt.status, issue ?? ""].join("|");
    // "missing-email" and "not-sent" are the server's placeholders when there is no recipient.
    const recipient = /^(missing-|not-sent$)/.test(receipt.recipientMasked ?? "") ? null : receipt.recipientMasked;
    const line = lines.get(key);
    if (line) {
      line.count += 1;
      if (line.recipient !== recipient) line.recipient = null;
    } else {
      lines.set(key, { key, channel: receipt.channel, status: receipt.status, recipient, count: 1, issue });
    }
  }
  return [...lines.values()];
}

/**
 * Why the whole message didn't reach the customer when no channel line says
 * so: nothing on record for any customer channel, or no channel set up.
 */
export function notificationOutboxIssue(
  outbox: Pick<OrderNotificationOutboxDto, "status" | "lastError" | "receipts">,
): NotificationIssue | null {
  const customerReceipts = outbox.receipts.filter((receipt) => receipt.channel !== "push");
  if (customerReceipts.length === 0) {
    const issue = notificationIssue(outbox.lastError);
    return issue ?? (outbox.status === "sent" ? "noChannel" : null);
  }
  return notificationChannelLines(customerReceipts).length === 0 ? "noChannel" : null;
}

/**
 * The message is turned off in Notifications: every customer channel skipped
 * it for that reason. Sending again would only be skipped again (R3-ORD-09).
 */
export function notificationTurnedOff(outbox: Pick<OrderNotificationOutboxDto, "lastError" | "receipts">): boolean {
  const attempted = attemptedCustomerReceipts(outbox.receipts);
  if (attempted.length === 0) return notificationIssue(outbox.lastError) === "turnedOff";
  return attempted.every((receipt) => receiptIssue(receipt) === "turnedOff");
}

/**
 * Whether sending (again) can reach the customer: not when every channel
 * lacks a recipient or isn't set up, or the message is turned off or no longer true.
 */
export function canSendNotificationAgain(outbox: Pick<OrderNotificationOutboxDto, "status" | "lastError" | "receipts">): boolean {
  const issue = notificationOutboxIssue(outbox);
  if (issue && UNSENDABLE_ISSUES.has(issue)) return false;
  if (notificationTurnedOff(outbox)) return false;
  if (!outbox.receipts.some((receipt) => receipt.channel !== "push")) return true;
  return attemptedCustomerReceipts(outbox.receipts).some((receipt) => !isOvertaken(receiptIssue(receipt)));
}
