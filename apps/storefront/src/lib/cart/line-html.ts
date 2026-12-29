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

/** The cart page's words on a line, already filled in with the line's name where they name it. */
interface CartLineHtmlWords {
  remove: string;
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

// Each stepper button keeps 24px (WCAG 2.5.8's least target) where a narrow column squeezes it. A "+" that is off says
// so (`aria-disabled`, cart-calls.ts) and keeps the focus: a `disabled` one drops the keyboard that just pressed it.
const STEPPER_BUTTON =
  "flex h-full w-11 min-w-6 items-center justify-center text-sm text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-disabled:cursor-not-allowed aria-disabled:text-muted-foreground aria-disabled:hover:bg-transparent sm:w-9";

/** One fact of a line's details, its text escaped, as a variant draws it (here: a block of its own). */
export type LineFact = (text: string, attribute: string, className?: string) => string;
const blockFact: LineFact = (text, attribute, className = "block") => `<span class="${className}" ${attribute}>${text}</span>`;

/**
 * What the buyer chose, as the host draws it (each fact on its own line), in
 * its four groups: the options, the purchase options, the answers to the
 * store's inputs (rows their controls replace by key, in every variant) and
 * how the line is fulfilled. A theme's other variants (theme-line.ts) draw
 * from the same groups.
 */
export function lineDetails(view: CartLineView, slots: CartLineHtmlSlots, fact = blockFact): [options: string, purchaseOptions: string, properties: string, fulfilment: string] {
  const { words } = slots;
  const options = view.options.map((each) => fact(`${escapeHtml(each.name)}: ${escapeHtml(each.label)}`, "data-cart-line-option")).join("");
  const purchaseOptions = view.purchaseOptions
    .map((each) => fact(escapeHtml(each.title), "data-cart-line-purchase-option", "block font-normal text-foreground"))
    .join("");
  // An input's row names its key: the app inputs' controls replace their rows once drawn.
  const rows = [
    ...view.inputs.map((input) => `<li class="break-words" data-property-key="${escapeHtml(input.key)}">${longAnswerHtml(input.text, words.answer)}</li>`),
    ...view.components.map((component) => `<li class="break-words" data-cart-line-component>${escapeHtml(component)}</li>`),
  ].join("");
  const edit = view.editHref
    ? `<a href="${escapeHtml(view.editHref)}" class="mt-0.5 inline-flex min-h-11 items-center text-sm font-normal text-foreground underline underline-offset-2 hover:text-primary sm:min-h-0" aria-label="${escapeHtml(words.editLabel)}"${slots.describedBy} ${cartCallAttributes("editCartLine", slots.cartKey)} data-cart-line-edit>${escapeHtml(words.edit)}</a>`
    : "";
  const properties = rows
    ? `<div class="mt-0.5 text-sm text-muted-foreground" data-cart-line-properties><ul${view.inputs.length > 0 ? ` id="${escapeHtml(slots.inputsId)}"` : ""}>${rows}</ul>${edit}</div>`
    : "";
  const fulfilment = view.fulfilment === "ships-free"
    ? fact(escapeHtml(words.shipsFree), 'data-cart-line-fulfilment="ships-free"', "block font-normal text-foreground")
    : view.fulfilment
      ? fact(escapeHtml(view.fulfilment === "digital" ? words.digital : words.service), `data-cart-line-fulfilment="${view.fulfilment}"`)
      : "";
  return [options, purchaseOptions, properties, fulfilment];
}

/** The `details` sub-part around what a variant drew. */
export const detailsPart = (inner: string): string => `<div class="mt-0.5 text-sm text-muted-foreground" data-part="line-details">${inner}</div>`;

/** The `remove` sub-part: the same named control in every variant, its look and content the variant's. */
export function lineRemove({ words, describedBy, cartKey }: CartLineHtmlSlots, look: string, content: string): string {
  return `<button type="button" aria-label="${escapeHtml(words.remove)}"${describedBy} ${cartCallAttributes("removeFromCart", cartKey)} data-part="line-remove" data-control="action" class="shrink-0 items-center justify-center rounded-control text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring ${look}">${content}</button>`;
}

function priceHtml(view: CartLineView, words: CartLineHtmlWords): string {
  // A free line reads as the receipt draws it: struck, then zero, heard as one phrase.
  const amount = view.compareAt
    ? `<span class="sr-only">${escapeHtml(words.freeLine(view.compareAt))}</span><span aria-hidden="true"><s class="me-1.5 text-muted-foreground" data-cart-line-compare-at>${escapeHtml(view.compareAt)}</s><span data-cart-line-amount>${escapeHtml(view.linePrice)}</span></span>`
    : `<span data-cart-line-amount>${escapeHtml(view.linePrice)}</span>`;
  const unit = view.unitPrice
    ? `<div class="text-sm tabular-nums text-muted-foreground" data-cart-line-unit-price>${escapeHtml(view.unitPrice)} ${escapeHtml(words.each)}</div>`
    : "";
  return `<div class="text-end" data-part="line-price"><div class="text-sm font-normal tabular-nums text-foreground sm:text-base" data-cart-line-price${view.free ? " data-cart-line-free" : ""}>${amount}</div>${unit}</div>`;
}

/**
 * A line's photo. On a buyer's private page (the Layout writes its allowed
 * image origins) a photo from any other host is the store's placeholder, as
 * the server draws it: the page's policy would block it.
 */
function lineImageUrl(url: string | null | undefined): string {
  const src = getProductImageUrl(url, 96);
  const allowed = typeof window === "undefined" ? undefined : (window as { __PRIVATE_IMAGE_ORIGINS__?: unknown }).__PRIVATE_IMAGE_ORIGINS__;
  return Array.isArray(allowed) && !cspSourcesAllowImage(src, allowed as string[], window.location.origin) ? PRODUCT_IMAGE_FALLBACK : src;
}

/** A line's sub-parts by their anatomy names (private-anatomy.ts) as the host draws them, each "" when the line has none. */
export function hostLineParts(view: CartLineView, slots: CartLineHtmlSlots): Record<string, string> {
  const { words, cartKey, describedBy } = slots;
  const key = escapeHtml(view.key);
  return {
    image: `<div class="h-16 w-16 max-w-full shrink-0 overflow-hidden rounded-card bg-muted sm:h-20 sm:w-20" data-part="line-image"><img src="${escapeHtml(lineImageUrl(view.image))}" alt="" width="80" height="80" loading="lazy" decoding="async" class="h-full w-full object-contain object-center" /></div>`,
    title: `<h3 class="text-sm font-normal text-foreground sm:text-base" data-part="line-title"><a href="${escapeHtml(view.productHref)}" class="line-clamp-2 break-words hover:text-muted-foreground" data-cart-line-name>${escapeHtml(view.name)}</a></h3>`,
    details: detailsPart(lineDetails(view, slots).join("")),
    inputs: `<div class="mt-1.5 grid max-w-sm gap-2" data-cart-line-inputs data-line-key="${key}" data-part="line-inputs" hidden></div>`,
    target: `<div class="mt-2 grid gap-2" data-buyer-ui-target="cart.line.after" data-buyer-ui-line="${key}" data-buyer-ui-line-name="${escapeHtml(view.lineName)}" hidden></div>`,
    remove: lineRemove(slots, "flex h-11 w-11 sm:h-9 sm:w-9", `<svg aria-hidden="true" class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M6 18L18 6M6 6l12 12" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`),
    // The stepper never shrinks beside a large price (the row wraps), nor below its 24px buttons and count with a
    // 4px border (88px) in a theme's narrow column (a layout node is a size container: its content never widens
    // a `min-content` track): it never cuts "−" or "+". Its edge is a border, so a theme's `border-width` and
    // `border-style` are what a buyer sees, and the save checks the edge it draws (or, with none, its fill).
    quantity: `<div class="flex h-11 min-w-22 shrink-0 items-center justify-center overflow-hidden rounded-control border border-border sm:h-9" data-part="line-quantity">
                <button type="button" aria-label="${escapeHtml(words.decrease)}"${describedBy} class="${STEPPER_BUTTON}" ${cartCallAttributes("updateCartQuantity", cartKey, view.decreaseTo)}>−</button>
                <span class="flex h-full min-w-8 items-center justify-center px-1 text-center text-sm tabular-nums text-foreground" aria-live="polite" data-cart-line-quantity>${escapeHtml(view.quantityText)}</span>
                <button type="button" aria-label="${escapeHtml(words.increase)}"${describedBy} ${view.increaseBlocked ? 'aria-disabled="true"' : ""} class="${STEPPER_BUTTON}" ${cartCallAttributes("updateCartQuantity", cartKey, view.increaseTo)}>+</button>
              </div>`,
    price: priceHtml(view, words),
    limit: view.stock?.state === "at-limit" && words.stock ? `<p class="mt-1 text-sm text-muted-foreground" data-cart-line-limit data-part="line-limit">${escapeHtml(words.stock)}</p>` : "",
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

export function cartLineHtml(view: CartLineView, slots: CartLineHtmlSlots): string {
  if (themeLine) return themeLine(view, slots);
  const parts = hostLineParts(view, slots);
  // The quantity and the price stay on every line, an issue or not: the issue says what is wrong under them.
  const quantityRow = `<div class="mt-2 flex min-h-11 flex-wrap items-center justify-between gap-2">
              ${parts.quantity}
              ${parts.price}
            </div>${parts.limit ? `
            ${parts.limit}` : ""}${parts.issue}`;
  return `
      <li class="@container py-3 first:pt-0" data-line-key="${escapeHtml(view.key)}" data-part="line"><div class="flex gap-3">
          ${parts.image}
          <div class="min-w-0 flex-1">
            <div class="flex justify-between gap-2">
              <div class="min-w-0">${parts.title}${parts.details}${parts.inputs}${parts.target}</div>
              ${parts.remove}
            </div>
            ${quantityRow}
            ${parts.rule}
          </div>
        </div></li>`;
}
