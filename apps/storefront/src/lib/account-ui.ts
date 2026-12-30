import type { BuyerOrderStatusWord } from "@scalius/shared/buyer-order-view";
// The account pages' one visual vocabulary. Every class reads the active
// theme's tokens (colours, radius, fonts), so the pages look native in every
// template: nothing here names a colour or a font.

/** One content width for every account page, so the nav never shifts. */
export const ACCOUNT_CONTAINER = "mx-auto w-full max-w-5xl px-page pb-end pt-group";

export const accountUi = {
  card: "rounded-card border border-border bg-background text-foreground",
  cardBody: "p-inside",
  cardTitle: "type-group text-foreground",
  muted: "text-sm text-muted-foreground",
  primaryButton: "button-main disabled:cursor-not-allowed disabled:opacity-60",
  secondaryButton: "button-line disabled:cursor-not-allowed disabled:opacity-60",
  textButton: "link press-area inline-flex min-h-control items-center gap-tie text-sm text-foreground",
  field: "field disabled:opacity-50",
  label: "mb-pair block text-sm text-foreground",
  fieldError: "mt-tie text-sm text-destructive",
  empty: "py-section text-center",
  emptyTitle: "type-group text-foreground",
  emptyBody: "mx-auto mt-tie max-w-sm text-sm text-muted-foreground",
  notice: "box-fill text-sm text-foreground",
  errorNotice: "rounded-card border border-destructive/30 bg-destructive/10 p-inside text-sm text-destructive",
} as const;

export type AccountTone = "success" | "danger" | "warning" | "neutral";

const TONES: Record<AccountTone, string> = {
  success: "bg-success/10 text-foreground",
  danger: "bg-destructive/10 text-destructive",
  warning: "bg-warning/15 text-foreground",
  neutral: "bg-muted text-foreground",
};

/** A status pill in the given tone. */
export function accountPill(tone: AccountTone): string {
  return `inline-flex items-center min-h-6 rounded-full px-pair text-sm ${TONES[tone]}`;
}

/** An order status in buyer tones: delivered green, cancelled red, the rest neutral. */
/** An order's pill tone, by the status word the API decided (`buyerView.status`). */
export function orderStatusTone(word: BuyerOrderStatusWord): AccountTone {
  if (word === "cancelled" || word === "returned" || word === "checkout_expired") return "danger";
  if (word === "delivered" || word === "picked_up" || word === "completed") return "success";
  return "neutral";
}
