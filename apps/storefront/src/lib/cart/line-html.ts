/**
 * The cart page's line, drawn as HTML from the line's view (`cartLineView`):
 * the same facts the drawer draws, in the cart page's markup and its
 * checkout-language words. Every value is escaped; the controls call the
 * cart page's globals (`removeFromCart`, `updateCartQuantity`, `editCartLine`).
 */
import { cartCallAttributes } from "./cart-calls";
import { PRODUCT_IMAGE_FALLBACK, getProductImageUrl } from "@/lib/product-media";
import { cspSourcesAllowImage } from "@scalius/shared/security-csp";
import { longAnswerHtml, type LongAnswerWords } from "@/lib/long-answer";
import { loadLazyScript } from "@/scripts/lazy-script";
import type { CartLineView } from "./line-view";
import { escapeHtml } from "@scalius/shared/html-escape";
import { stepperHtml, stepperView } from "./stepper";

/** What lies behind the thing on the photo, as its address says it. The cart opens with this script: `photo-ground.ts` and `words-lang.ts` say the same for the other pages, and are four times its weight. */
const groundOf = (url: string | null | undefined): string => {
  const ground = /#(white|clear|scene)/.exec(url ?? "")?.[1];
  return ground ? ` data-ground="${ground}"` : "";
};

/** The cart page's words on a line, already filled in with the line's name where they name it. */
interface CartLineHtmlWords {
  /** "Remove Rice from cart": what the control is called. */
  remove: string;
  /** "Remove": what its link says. */
  removeWord: string;
  decrease: string;
  increase: string;
  edit: string;
  editLabel: string;
  each: string;
  digital: string;
  service: string;
  shipsFree: string;
  /** A free line's price as one phrase ("Free, was ৳150"). */
  freeLine: (was: string) => string;
  /** What the line says about its stock (`cartLineStockText`), or null. */
  stock: string | null;
  /** A long answer's fold ("Show more"). */
  answer: LongAnswerWords;
}

export interface CartLineHtmlSlots {
  words: CartLineHtmlWords;
  /** The line's key (its controls call the cart by it, `cart-calls.ts`). */
  cartKey: string;
  /** The id of the line's inputs list (they describe its controls). */
  inputsId: string;
  /** The controls' ` aria-describedby="…"` attribute, or "". */
  describedBy: string;
  /** The line's issue and its repair, drawn under its quantity and price; "" without one. */
  issueBlock: string;
  /** A store app's rule about the line; "" without one. */
  ruleBlock: string;
}

/** One fact of a line's details, its text escaped, as a variant draws it (here: a block of its own). */
export type LineFact = (text: string, attribute: string, className?: string) => string;
const blockFact: LineFact = (text, attribute, className = "block") => `<span class="${className}" ${attribute}>${text}</span>`;

/**
 * What the buyer chose, each fact on its own line, in its four groups: the options, the purchase options, the answers to the
 * store's inputs (rows their controls replace by key, in every variant) and
 * how the line is fulfilled. A theme's other variants (theme-line.ts) draw
 * from the same groups.
 */
export function lineDetails(view: CartLineView, slots: CartLineHtmlSlots, fact = blockFact): [options: string, purchaseOptions: string, properties: string, fulfilment: string] {
  const { words } = slots;
  const options = view.options.map((each) => fact(`${escapeHtml(each.name)}: ${escapeHtml(each.label)}`, "data-cart-line-option")).join("");
  const purchaseOptions = view.purchaseOptions
    .map((each) => fact(escapeHtml(each.title), "data-cart-line-purchase-option", "block text-foreground"))
    .join("");
  // An input's row names its key: the app inputs' controls replace their rows once drawn.
  const rows = [
    ...view.inputs.map((input) => `<li class="break-words" data-property-key="${escapeHtml(input.key)}">${longAnswerHtml(input.text, words.answer)}</li>`),
    ...view.components.map((component) => `<li class="break-words" data-cart-line-component>${escapeHtml(component)}</li>`),
  ].join("");
  const edit = view.editHref
    ? `<a href="${escapeHtml(view.editHref)}" class="link press-area inline-flex items-center text-foreground" aria-label="${escapeHtml(words.editLabel)}"${slots.describedBy} ${cartCallAttributes("editCartLine", slots.cartKey)} data-cart-line-edit>${escapeHtml(words.edit)}</a>`
    : "";
  const properties = rows
    ? `<div class="text-sm text-muted-foreground" data-cart-line-properties><ul${view.inputs.length > 0 ? ` id="${escapeHtml(slots.inputsId)}"` : ""}>${rows}</ul>${edit}</div>`
    : "";
  const fulfilment = view.fulfilment === "ships-free"
    ? fact(escapeHtml(words.shipsFree), 'data-cart-line-fulfilment="ships-free"', "block text-foreground")
    : view.fulfilment
      ? fact(escapeHtml(view.fulfilment === "digital" ? words.digital : words.service), `data-cart-line-fulfilment="${view.fulfilment}"`)
      : "";
  return [options, purchaseOptions, properties, fulfilment];
}

/**
 * What the buyer chose as the store's own line says it: the values alone on one line ("43 · Slate"), wrapped and never
 * cut, since they are what tells two lines of one product apart; then what is more than an option.
 */
function lineValues(view: CartLineView, slots: CartLineHtmlSlots, separator = " · "): string {
  const [, purchaseOptions, properties, fulfilment] = lineDetails(view, slots);
  const values = view.options.map((each) => escapeHtml(each.label)).join(separator);
  return (values && `<span class="block break-words" data-cart-line-options>${values}</span>`) + purchaseOptions + properties + fulfilment;
}

/** The `details` sub-part around what a variant drew. */
export const detailsPart = (inner: string): string => `<div class="min-w-0 text-sm text-muted-foreground" data-part="line-details">${inner}</div>`;

/**
 * The `remove` sub-part: the same named control in every variant, its look and content the variant's. At one piece the
 * stepper's own bin is that control (stepper.ts), so a line never shows two.
 */
export function lineRemove(view: CartLineView, { words, describedBy, cartKey }: CartLineHtmlSlots, look: string, content: string): string {
  if (view.decreaseTo === 0) return "";
  return `<button type="button" aria-label="${escapeHtml(words.remove)}"${describedBy} ${cartCallAttributes("removeFromCart", cartKey)} data-part="line-remove" data-control="action" class="press press-area shrink-0 items-center justify-center rounded-control text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring ${look}">${content}</button>`;
}

const unitPriceHtml = (view: CartLineView, words: CartLineHtmlWords): string => `${escapeHtml(view.unitPrice ?? "")} ${escapeHtml(words.each)}`;

function priceHtml(view: CartLineView, words: CartLineHtmlWords, unitUnder = true): string {
  // A free line reads as the receipt draws it: struck, then zero, heard as one phrase.
  const amount = view.compareAt
    ? `<span class="sr-only">${escapeHtml(words.freeLine(view.compareAt))}</span><span aria-hidden="true"><s class="me-tie font-normal text-muted-foreground" data-cart-line-compare-at>${escapeHtml(view.compareAt)}</s><span data-cart-line-amount>${escapeHtml(view.linePrice)}</span></span>`
    : `<span data-cart-line-amount>${escapeHtml(view.linePrice)}</span>`;
  const unit = view.unitPrice && unitUnder
    ? `<div class="text-sm font-normal tabular-nums text-muted-foreground" data-cart-line-unit-price>${unitPriceHtml(view, words)}</div>`
    : "";
  return `<div class="text-end" data-part="line-price"><div class="text-sm font-semibold tabular-nums text-foreground" data-cart-line-price${view.free ? " data-cart-line-free" : ""}>${amount}</div>${unit}</div>`;
}

/**
 * A line's photo. On a buyer's private page (the Layout writes its allowed
 * image origins) a photo from any other host is the store's placeholder, as
 * the server draws it: the page's policy would block it.
 */
function lineImageUrl(url: string | null | undefined): string {
  const src = getProductImageUrl(url, 128);
  const allowed = typeof window === "undefined" ? undefined : (window as { __PRIVATE_IMAGE_ORIGINS__?: unknown }).__PRIVATE_IMAGE_ORIGINS__;
  return Array.isArray(allowed) && !cspSourcesAllowImage(src, allowed as string[], window.location.origin) ? PRODUCT_IMAGE_FALLBACK : src;
}

/** A line's sub-parts by their anatomy names (private-anatomy.ts) as the host draws them, each "" when the line has none. */
export function hostLineParts(view: CartLineView, slots: CartLineHtmlSlots): Record<string, string> {
  const { words, cartKey, describedBy } = slots;
  const key = escapeHtml(view.key);
  return {
    image: `<a href="${escapeHtml(view.productHref)}" tabindex="-1" aria-hidden="true" class="photo-table block size-16 max-w-full shrink-0 overflow-hidden rounded-control" data-part="line-image"${groundOf(view.image)}><img src="${escapeHtml(lineImageUrl(view.image))}" alt="" width="64" height="64" loading="lazy" decoding="async" class="photo" /></a>`,
    title: `<h3 class="press-lines min-w-0 text-sm font-semibold text-foreground" data-part="line-title"><a href="${escapeHtml(view.productHref)}" class="-mt-tie min-w-11 line-clamp-2 break-words pt-tie"${/[\u0985-\u09F1]/.test(view.name) ? ' lang="bn"' : ""} data-cart-line-name>${escapeHtml(view.name)}</a></h3>`,
    details: detailsPart(lineValues(view, slots)),
    inputs: `<div class="mt-pair grid max-w-form gap-pair" data-cart-line-inputs data-line-key="${key}" data-part="line-inputs" hidden></div>`,
    target: `<div class="mt-pair grid gap-pair" data-buyer-ui-target="cart.line.after" data-buyer-ui-line="${key}" data-buyer-ui-line-name="${escapeHtml(view.lineName)}" hidden></div>`,
    remove: lineRemove(view, slots, "inline-flex size-9", `<svg aria-hidden="true" class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M6 18L18 6M6 6l12 12" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`),
    quantity: stepperHtml(stepperView(view.increaseTo - 1, view.increaseBlocked !== null), {
      count: view.quantityText,
      countAttribute: "data-cart-line-quantity",
      labels: { decrease: words.decrease, increase: words.increase, remove: words.remove },
      less: `${describedBy} ${view.decreaseTo === 0 ? cartCallAttributes("removeFromCart", cartKey) : cartCallAttributes("updateCartQuantity", cartKey, view.decreaseTo)}`,
      more: `${describedBy} ${cartCallAttributes("updateCartQuantity", cartKey, view.increaseTo)}`,
    }),
    price: priceHtml(view, words),
    limit: view.stock?.state === "at-limit" && words.stock ? `<p class="text-sm text-muted-foreground" data-cart-line-limit data-part="line-limit">${escapeHtml(words.stock)}</p>` : "",
    issue: slots.issueBlock,
    rule: slots.ruleBlock,
  };
}

/** The theme's line (theme-line.ts) once loaded; null where its file could not load (the host's line draws). */
let themeLine: ((view: CartLineView, slots: CartLineHtmlSlots) => string) | null | undefined;
let themeLineLoad: Promise<void> | undefined;

/**
 * The load the page's lines wait for before they draw, or undefined when
 * they draw now. Only a page whose theme arranged the line has its
 * `<template data-cart-line-template>` (read once found), and only it loads
 * the theme's line (theme-line.ts): a default cart never downloads the
 * variants or their words.
 */
export function cartLinePending(): Promise<void> | undefined {
  if (themeLine !== undefined) return undefined;
  const lineMarkup = document.querySelector<HTMLTemplateElement>("template[data-cart-line-template]")?.innerHTML;
  return lineMarkup === undefined ? undefined : themeLineLoad ??= loadLazyScript(() => import("./theme-line"), { draftRestores: true }).then(
    ({ cartLineFromTemplate }) => {
      themeLine = (view, slots) => cartLineFromTemplate(lineMarkup, view, slots);
    },
    () => {
      themeLine = null;
    },
  );
}

/**
 * Under what was chosen, from two pieces on: what one costs, and the whole line out in one press. At one piece the
 * stepper's bin is that way out, and the same row stands there unseen: so a line is as high with one piece as with ten,
 * in every language and width, and nothing below it moves under a finger on the stepper.
 */
function lineFoot(view: CartLineView, slots: CartLineHtmlSlots): string {
  const { words } = slots;
  const row = "flex flex-wrap items-baseline gap-x-field text-sm tabular-nums text-muted-foreground";
  if (view.decreaseTo === 0) return `<div class="invisible ${row}" aria-hidden="true"><span>${escapeHtml(view.linePrice)} ${escapeHtml(words.each)}</span><span>${escapeHtml(words.removeWord)}</span></div>`;
  const unit = view.unitPrice ? `<span data-cart-line-unit-price>${unitPriceHtml(view, words)}</span>` : "";
  return `<div class="${row}">${unit}${lineRemove(view, slots, "link min-h-0", escapeHtml(words.removeWord))}</div>`;
}

export function cartLineHtml(view: CartLineView, slots: CartLineHtmlSlots): string {
  if (themeLine) return themeLine(view, slots);
  const parts = hostLineParts(view, slots);
  // The name with the line's sum; under it what was chosen and what one costs, with how many. Only then, across the line, what is asked of
  // the buyer: an answer, a repair, a rule. So the two rows every line has stand alike in all of them.
  return `
      <li class="@container py-field first:pt-0" data-line-key="${escapeHtml(view.key)}" data-part="line"><div class="flex gap-field">
          ${parts.image}
          <div class="min-w-0 flex-1">
            <div class="flex items-start justify-between gap-field">${parts.title}<div class="shrink-0">${priceHtml(view, slots.words, false)}</div></div>
            <div class="mt-tie flex flex-wrap items-start justify-between gap-x-field gap-y-pair"><div class="min-w-0 flex-1 basis-28">${parts.details}${lineFoot(view, slots)}</div>${parts.quantity}</div>
            ${parts.limit}${parts.inputs}${parts.target}${parts.issue}
            ${parts.rule}
          </div>
        </div></li>`;
}
