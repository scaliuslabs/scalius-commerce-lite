import type { BuyerOrderStatusWord } from "@scalius/shared/buyer-order-view";
// The account pages' one visual vocabulary. Every class reads the active
// theme's tokens (colours, radius, fonts), so the pages look native in every
// template: nothing here names a colour or a font.

/** One content width for every account page, so the nav never shifts. */
export const ACCOUNT_CONTAINER = "mx-auto w-full max-w-5xl px-4 pb-16 pt-6 sm:px-6 sm:pt-8 lg:px-8";

export const accountUi = {
  card: "rounded-card border border-border bg-background text-foreground",
  cardBody: "p-4 sm:p-5",
  cardTitle: "text-base font-semibold text-foreground",
  muted: "text-sm text-muted-foreground",
  primaryButton:
    "inline-flex min-h-11 items-center justify-center gap-2 rounded-button bg-primary px-5 text-sm font-semibold text-primary-foreground hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-60",
  secondaryButton:
    "inline-flex min-h-11 items-center justify-center gap-2 rounded-button border border-border bg-background px-4 text-sm font-semibold text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60",
  textButton: "inline-flex min-h-11 items-center gap-1 text-sm font-normal text-primary hover:underline",
  field:
    "w-full rounded-control border border-input bg-background px-3 py-2.5 text-base text-foreground outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/20 aria-[invalid=true]:border-destructive disabled:opacity-50 sm:text-sm",
  label: "mb-1.5 block text-sm font-normal text-foreground",
  fieldError: "mt-1 text-sm text-destructive",
  empty: "rounded-card border border-dashed border-border px-6 py-12 text-center",
  emptyTitle: "text-base font-semibold text-foreground",
  emptyBody: "mx-auto mt-1 max-w-sm text-sm text-muted-foreground",
  notice: "rounded-card border border-border bg-muted/40 p-4 text-sm text-foreground",
  errorNotice: "rounded-card border border-destructive/30 bg-destructive/10 p-4 text-sm font-normal text-destructive",
} as const;

export type AccountTone = "success" | "danger" | "warning" | "neutral";

const TONES: Record<AccountTone, string> = {
  success: "bg-primary/10 text-primary-ink",
  danger: "bg-destructive/10 text-destructive",
  warning: "bg-warning/15 text-foreground",
  neutral: "bg-muted text-foreground",
};

/** A status pill in the given tone. */
export function accountPill(tone: AccountTone): string {
  return `inline-flex items-center rounded-full px-2.5 py-0.5 text-sm font-normal ${TONES[tone]}`;
}

/** An order status in buyer tones: delivered green, cancelled red, the rest neutral. */
/** An order's pill tone, by the status word the API decided (`buyerView.status`). */
export function orderStatusTone(word: BuyerOrderStatusWord): AccountTone {
  if (word === "cancelled" || word === "returned" || word === "checkout_expired") return "danger";
  if (word === "delivered" || word === "picked_up" || word === "completed") return "success";
  return "neutral";
}
