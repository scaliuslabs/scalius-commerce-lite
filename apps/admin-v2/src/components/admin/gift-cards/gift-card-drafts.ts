// What the Issue dialog sends, as pure functions (tested without a DOM).
import type { GiftCardMessageKey } from "~/i18n/gift-cards";
import { adminPhoneProblem } from "~/components/admin/shared/AdminPhoneInput";
import type { IssueGiftCardInput } from "./use-gift-card-mutations";
import {
  giftCardAmountMinor,
  giftCardExpiresAtFromDay,
  isValidExpiryDay,
  isValidRecipientEmail,
} from "./gift-card-format";

type DeliverBy = "email" | "sms";
export type IssueField = "amount" | "expiry" | "contact" | "notify";
export type IssueErrors = Partial<Record<IssueField, GiftCardMessageKey>>;

export interface IssueDraft {
  amount: number | null;
  hasExpiry: boolean;
  expiryDay: string;
  customer: { id: string; name: string } | null;
  recipientName: string;
  deliverBy: DeliverBy;
  contact: string;
  message: string;
  note: string;
  notify: boolean;
}

/** No expiry by default (Wave B §4.2); "send now" on. */
export const EMPTY_ISSUE_DRAFT: IssueDraft = {
  amount: null,
  hasExpiry: false,
  expiryDay: "",
  customer: null,
  recipientName: "",
  deliverBy: "email",
  contact: "",
  message: "",
  note: "",
  notify: true,
};

/** Where "send now" would go: the recipient's contact, else the customer. */
function hasDeliveryTarget(draft: IssueDraft): boolean {
  return Boolean(draft.contact.trim()) || draft.customer !== null;
}

export function validateIssueDraft(draft: IssueDraft, currencyCode: string, now: Date | number = Date.now()): IssueErrors {
  const errors: IssueErrors = {};
  if (giftCardAmountMinor(draft.amount, currencyCode) === null) errors.amount = "amountRequired";
  if (draft.hasExpiry && !isValidExpiryDay(draft.expiryDay, now)) errors.expiry = "expiryInvalid";
  const contact = draft.contact.trim();
  if (contact) {
    if (draft.deliverBy === "email" && !isValidRecipientEmail(contact)) errors.contact = "emailInvalid";
    const phone = draft.deliverBy === "sms" ? adminPhoneProblem(contact) : null;
    if (phone) errors.contact = phone === "phoneCodeMissing" ? phone : "phoneInvalid";
  }
  if (draft.notify && !hasDeliveryTarget(draft)) errors.notify = "notifyNeedsTarget";
  return errors;
}

/**
 * The issue request. Empty optional fields are left out and the recipient gets
 * exactly one contact (the chosen channel). The expiry is always explicit, so
 * the card is what the dialog showed: no date means it never expires.
 */
export function issueRequestBody(draft: IssueDraft): IssueGiftCardInput {
  const contact = draft.contact.trim();
  const name = draft.recipientName.trim();
  const recipient = name || contact
    ? {
      ...(name ? { name } : {}),
      ...(contact && draft.deliverBy === "email" ? { email: contact } : {}),
      ...(contact && draft.deliverBy === "sms" ? { phone: contact } : {}),
    }
    : null;
  const expiresAt = draft.hasExpiry ? giftCardExpiresAtFromDay(draft.expiryDay) : null;
  const message = draft.message.trim();
  const note = draft.note.trim();
  return {
    amount: draft.amount ?? 0,
    expiresAt,
    ...(draft.customer ? { customerId: draft.customer.id } : {}),
    ...(recipient ? { recipient } : {}),
    ...(message ? { message } : {}),
    ...(note ? { note } : {}),
    notify: draft.notify && hasDeliveryTarget(draft),
  };
}

/** The dialog field an API field error belongs to (`details.field`, e.g. `recipient.phone`), or null. */
export function issueFieldForServerPath(path: string): IssueField | null {
  if (path === "recipient" || path.startsWith("recipient.")) return "contact";
  if (path === "amount") return "amount";
  if (path === "expiresAt") return "expiry";
  return null;
}
