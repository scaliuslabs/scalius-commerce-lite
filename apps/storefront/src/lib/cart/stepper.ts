/**
 * The one stepper of a thing that is in the cart: the cart page, the drawer and a card draw it from here, so "less",
 * "more" and "take it out" look and answer the same wherever the buyer meets them.
 *
 * At one piece the bin stands in the minus's place: a minus that does nothing, or that silently removes, is never drawn.
 * Drawn 104 x 36 (36, 32, 36); each button takes a press on 48 x 48, which grows into the number and the room around it.
 */
import { escapeHtml } from "@scalius/shared/html-escape";

export interface StepperView {
  /** What the first button does: one less, or out of the cart. */
  less: "minus" | "bin";
  lessTo: number;
  moreTo: number;
  /** "+" can't answer: the store has no more, or it is being asked. It says so and keeps the focus. */
  moreOff: boolean;
}

export function stepperView(quantity: number, moreOff = false): StepperView {
  return { less: quantity > 1 ? "minus" : "bin", lessTo: Math.max(0, quantity - 1), moreTo: quantity + 1, moreOff };
}

/** What each part of the stepper wears. Its edge is a border, so a theme's tokens for `line-quantity` are what a buyer sees. */
export const STEPPER_LOOK = {
  box: "inline-flex h-9 w-26 shrink-0 items-stretch rounded-control border border-input text-foreground",
  button:
    "relative flex min-w-0 flex-1 items-center justify-center rounded-control before:absolute before:-inset-1.5 before:content-[''] hover:bg-muted active:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-disabled:cursor-not-allowed aria-disabled:text-muted-foreground aria-disabled:hover:bg-transparent",
  count: "pointer-events-none flex w-8 shrink-0 items-center justify-center text-sm font-semibold tabular-nums",
} as const;

/** The marks' paths, on a field of 24 with a line of 2. */
export const STEPPER_MARKS = {
  minus: ["M5 12h14"],
  plus: ["M5 12h14", "M12 5v14"],
  bin: ["M3 6h18", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2", "M10 11v6", "M14 11v6"],
} as const;

const markHtml = (mark: keyof typeof STEPPER_MARKS): string =>
  `<svg class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${STEPPER_MARKS[mark].map((d) => `<path d="${d}"/>`).join("")}</svg>`;

/** The stepper as HTML. `less` and `more` are the buttons' own attributes (what they call), already escaped. */
export function stepperHtml(view: StepperView, input: {
  count: string;
  countAttribute?: string;
  labels: { decrease: string; increase: string; remove: string };
  less: string;
  more: string;
}): string {
  const bin = view.less === "bin";
  return `<div class="${STEPPER_LOOK.box}" data-part="line-quantity"><button type="button" class="${STEPPER_LOOK.button}" aria-label="${escapeHtml(bin ? input.labels.remove : input.labels.decrease)}"${bin ? ' data-part="line-remove"' : ""} data-stepper-less ${input.less}>${markHtml(view.less)}</button><span class="${STEPPER_LOOK.count}" aria-live="polite" ${input.countAttribute ?? ""}>${escapeHtml(input.count)}</span><button type="button" class="${STEPPER_LOOK.button}" aria-label="${escapeHtml(input.labels.increase)}"${view.moreOff ? ' aria-disabled="true"' : ""} data-stepper-more ${input.more}>${markHtml("plus")}</button></div>`;
}

/** How long the bin must have stood before it answers: a quick second press on "minus" is not a wish to remove. */
const BIN_STANDS_MS = 400;
const binSince = new Map<string, number>();

/** Said when a press takes a line down to one piece: from now on its first button is the bin. */
export function binAppeared(key: string, now = performance.now()): void {
  binSince.set(key, now);
}

/** Whether a press on the bin is meant for the bin. */
export function binAnswers(key: string, now = performance.now()): boolean {
  return now - (binSince.get(key) ?? -BIN_STANDS_MS) >= BIN_STANDS_MS;
}
