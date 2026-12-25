// Pure presentation rules for the Gift cards pages (Wave B §4, §9.1). No
// code material ever passes through here: staff see the last 4 only.
import { isEmailAddress } from "@scalius/shared/text-scan";
import { commerceCalendarDateKey, commerceCalendarDayBounds } from "@scalius/shared/commerce-time";
import { getStoreTimeZone } from "~/lib/store-time-zone";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { toMinor } from "@scalius/shared/money";
import { unixToDate } from "@scalius/shared/timestamps";
import type { BadgeVariant } from "~/components/ui/badge";
import { formatDateTime } from "~/i18n";
import type { GiftCardMessageKey } from "~/i18n/gift-cards";
import { formatSavedMinorAmount } from "~/lib/order-money-format";
import type { AdjustGiftCardInput } from "./use-gift-card-mutations";

export type GiftCardTimestamp = string | number | null | undefined;

/** What staff read in the Status column: Shopify's Active / Disabled / Expired / Used up. */
export type GiftCardDisplayStatus = "active" | "disabled" | "expired" | "usedUp";

export function giftCardDisplayStatus(card: { status: string; expired: boolean; balanceMinor: number }): GiftCardDisplayStatus {
  if (card.status === "disabled") return "disabled";
  if (card.expired) return "expired";
  if (card.balanceMinor <= 0) return "usedUp";
  return "active";
}

/** DESIGN.md status table: active is success, expired critical, the rest neutral. */
export const GIFT_CARD_STATUS_BADGE: Record<GiftCardDisplayStatus, BadgeVariant> = {
  active: "success",
  disabled: "secondary",
  expired: "destructive",
  usedUp: "secondary",
};

/** "•••• 7K2Q": how a card is named everywhere in the dashboard. */
export function maskedGiftCard(last4: string): string {
  return `•••• ${last4}`;
}

/** A card's minor-unit amount in its own currency, e.g. "৳1,000.00". */
export function formatGiftCardMoney(amountMinor: number, currencyCode: string): string {
  return formatSavedMinorAmount(amountMinor, { currencyCode, decimalPlaces: getDecimalPlaces(currencyCode) });
}

function epochSeconds(value: GiftCardTimestamp): number | null {
  const date = unixToDate(value ?? null);
  return date ? Math.floor(date.getTime() / 1_000) : null;
}

/**
 * The last store day (the store's zone, YYYY-MM-DD) a card can be used. Cards expire
 * at an instant; one that expires at midnight is last usable the day before.
 */
export function giftCardLastDay(expiresAt: GiftCardTimestamp): string | null {
  const seconds = epochSeconds(expiresAt);
  return seconds === null ? null : commerceCalendarDateKey(getStoreTimeZone(), (seconds - 1) * 1_000);
}

/** The last usable day as a medium date in the dashboard language. */
export function formatGiftCardLastDay(expiresAt: GiftCardTimestamp): string | null {
  const seconds = epochSeconds(expiresAt);
  return seconds === null ? null : formatDateTime(new Date((seconds - 1) * 1_000), { dateStyle: "medium" });
}

/** A chosen last day → the ISO instant it ends (the next store midnight), or null when not a date. */
export function giftCardExpiresAtFromDay(day: string): string | null {
  try {
    return new Date((commerceCalendarDayBounds(getStoreTimeZone(), day).end + 1) * 1_000).toISOString();
  } catch {
    return null;
  }
}

/** Today in the store's time zone, for the expiry field's `min`. */
export function todayStoreDay(now: Date | number = Date.now()): string {
  return commerceCalendarDateKey(getStoreTimeZone(), now);
}

/** An expiry day must be today or later (a card that ends today still works until midnight). */
export function isValidExpiryDay(day: string, now: Date | number = Date.now()): boolean {
  return giftCardExpiresAtFromDay(day) !== null && day >= todayStoreDay(now);
}

/** A typed amount (major units) → minor units in the currency; null when not a positive amount. */
export function giftCardAmountMinor(amount: number | null, currencyCode: string): number | null {
  if (amount === null || !Number.isFinite(amount) || amount <= 0) return null;
  try {
    const minor = toMinor(amount, getDecimalPlaces(currencyCode));
    return minor > 0 ? minor : null;
  } catch {
    return null;
  }
}

export function isValidRecipientEmail(value: string): boolean {
  return isEmailAddress(value.trim());
}

export type AdjustDirection = "increase" | "decrease";
export type AdjustErrors = Partial<Record<"amount" | "reason", GiftCardMessageKey>>;

/** The signed adjustment (major units for the API, minor for the preview), or why it can't be sent. */
export function adjustmentFor(
  input: { direction: AdjustDirection; amount: number | null; reason: string },
  card: { balanceMinor: number; currencyCode: string },
): { body: AdjustGiftCardInput; deltaMinor: number } | { errors: AdjustErrors } {
  const errors: AdjustErrors = {};
  const minor = giftCardAmountMinor(input.amount, card.currencyCode);
  if (minor === null) errors.amount = "amountRequired";
  else if (input.direction === "decrease" && minor > card.balanceMinor) errors.amount = "belowZero";
  const reason = input.reason.trim();
  if (!reason) errors.reason = "reasonRequired";
  if (errors.amount || errors.reason || minor === null || input.amount === null) return { errors };
  const sign = input.direction === "decrease" ? -1 : 1;
  return { body: { amount: sign * input.amount, reason }, deltaMinor: sign * minor };
}
