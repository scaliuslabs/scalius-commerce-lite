// The checkout's payment methods as the buyer chooses between them: one card
// per method (a radio in a radiogroup), and under all of them the one place
// for what the chosen one asks (its test-mode notice, card form and the Pay
// button the page moves there). Nothing opens or folds between the methods, so
// a press never moves a row, and Pay never comes under the finger that chose.
// The theme's `checkout.paymentChoices` says how the methods look: `list`, one
// row each, or `tiles`, a grid. The page states the style on its container
// (`data-payment-choices`); which methods show, their order and every action
// stay the checkout's own (lib/checkout/index.ts). The theme editor's sample
// checkout draws its sample methods with the same parts.
import type { GatewayPresentation } from "./gateway-presentation";

/** The one place of the chosen method's details, in either style: under all the methods. */
export const PAYMENT_CHOICE_DETAILS_ID = "paymentChoiceDetails";

export interface PaymentChoiceParts {
  card: HTMLElement;
  /** The radio (a button), or the one method's row when it is the only one. */
  control: HTMLElement;
  details: HTMLElement;
}

function appendTextElement(parent: HTMLElement, tagName: keyof HTMLElementTagNameMap, className: string, text: string): HTMLElement {
  const element = document.createElement(tagName);
  element.className = className;
  element.textContent = text;
  parent.appendChild(element);
  return element;
}

function appendProviderIdentity(parent: HTMLElement, presentation: GatewayPresentation): void {
  // One badge size for every method (Shopify's payment rows): a brand's
  // wordmark fills it, a plain icon sits in its middle. Marks are drawn for
  // white, so the badge stays white in the dark colours unless the mark has
  // a dark version.
  if (!presentation.markSrc) return;
  const identity = document.createElement("span");
  identity.className =
    `flex h-8 w-12 shrink-0 items-center justify-center rounded-control border border-border bg-white px-tie${presentation.darkMarkSrc ? " dark:bg-background" : ""}`;
  identity.setAttribute("aria-hidden", "true");
  const wordmark = presentation.markKind === "wordmark";
  const light = document.createElement("img");
  light.src = presentation.markSrc;
  light.alt = "";
  light.width = wordmark ? 52 : 20;
  light.height = 20;
  light.className = wordmark ? "h-5 w-full object-contain" : "h-5 w-5 object-contain";
  if (presentation.darkMarkSrc) light.classList.add("dark:hidden");
  identity.appendChild(light);
  if (presentation.darkMarkSrc) {
    const dark = document.createElement("img");
    dark.src = presentation.darkMarkSrc;
    dark.alt = "";
    dark.width = 20;
    dark.height = 20;
    dark.className = "hidden h-5 w-5 object-contain dark:block";
    identity.appendChild(dark);
  }
  parent.appendChild(identity);
}

/** The radio's circle, before the words: the eye finds what is chosen down one line. */
function appendRadioMark(control: HTMLElement): void {
  const check = document.createElement("span");
  check.className = "method-check flex size-5 shrink-0 items-center justify-center rounded-full border-2 border-input";
  check.setAttribute("aria-hidden", "true");
  const dot = document.createElement("span");
  dot.className = "check-dot hidden size-2.5 rounded-full bg-foreground";
  check.appendChild(dot);
  control.appendChild(check);
}

function appendPaymentChoiceContent(
  control: HTMLElement,
  presentation: GatewayPresentation,
  label: string,
  showRadio: boolean,
): void {
  if (showRadio) appendRadioMark(control);
  const copy = document.createElement("div");
  copy.className = "min-w-0 flex-1";
  appendTextElement(copy, "p", "type-group text-foreground", label);
  if (presentation.description) appendTextElement(copy, "p", "text-sm text-muted-foreground", presentation.description);
  control.appendChild(copy);
  appendProviderIdentity(control, presentation);
  control.setAttribute(
    "aria-label",
    [label, presentation.description, presentation.providerLabel].filter(Boolean).join(". "),
  );
}

/** One method's card, control and details, unattached. */
export function buildPaymentChoice(input: {
  id: string;
  presentation: GatewayPresentation;
  label: string;
  /** The only method: a row, not a radio. */
  single: boolean;
  /** The first method takes the radiogroup's tab stop. */
  first: boolean;
}): PaymentChoiceParts {
  const { id, presentation, label, single, first } = input;
  const card = document.createElement("div");
  card.className = "payment-method-card rounded-card border border-input bg-background";
  card.dataset.method = id;
  card.dataset.part = "payment-method";

  const control = single ? document.createElement("div") : document.createElement("button");
  const row = "flex h-full min-h-control-form w-full items-center gap-field rounded-card px-inside py-pair text-start";
  control.className = single ? row : `payment-method-control press appearance-none ${row} focus-visible:-outline-offset-2 disabled:cursor-wait`;
  if (control instanceof HTMLButtonElement) {
    control.type = "button";
    control.id = `payment-method-${id}`;
    control.setAttribute("role", "radio");
    control.setAttribute("aria-checked", "false");
    // A radio may not carry aria-expanded; aria-controls names the revealed details.
    control.setAttribute("aria-controls", `payment-details-${id}`);
    control.tabIndex = first ? 0 : -1;
  }
  appendPaymentChoiceContent(control, presentation, label, !single);
  card.appendChild(control);

  const details = document.createElement("div");
  details.id = `payment-details-${id}`;
  details.dataset.part = "payment-details";
  details.className = "payment-method-details hidden space-y-field";
  if (!single) details.setAttribute("aria-labelledby", `payment-method-${id}`);
  return { card, control, details };
}

/** A method's parts into the page: its card among the others, its details in the one place under them. */
export function placePaymentChoice(container: HTMLElement, parts: PaymentChoiceParts): void {
  container.appendChild(parts.card);
  document.getElementById(PAYMENT_CHOICE_DETAILS_ID)?.appendChild(parts.details);
}

/** Every method and its details out of the page. */
export function clearPaymentChoices(container: HTMLElement | null): void {
  container?.replaceChildren();
  document.getElementById(PAYMENT_CHOICE_DETAILS_ID)?.replaceChildren();
}

/** The details of one method. */
export function paymentChoiceDetails(methodId: string): HTMLElement | null {
  return document.getElementById(`payment-details-${methodId}`);
}

/**
 * The chosen method marked (its radio, frame and details, with Pay at their
 * end), every other one not. The new part stands before the last one goes:
 * for an instant without either the page is shorter, and one who has scrolled
 * down to Pay has it jump under the finger.
 */
export function applySelectedPaymentChoice(methodId: string | null): void {
  const chosen = methodId === null ? null : paymentChoiceDetails(methodId);
  const pay = document.getElementById("paymentActionHost");
  chosen?.classList.remove("hidden");
  if (chosen && pay && pay.parentElement !== chosen) chosen.appendChild(pay);
  document.querySelectorAll(".payment-method-card").forEach((card) => {
    const el = card as HTMLElement;
    const isSelected = el.dataset.method === methodId;
    const control = el.querySelector<HTMLButtonElement>(".payment-method-control");
    const details = el.dataset.method ? paymentChoiceDetails(el.dataset.method) : null;
    if (control) {
      control.setAttribute("aria-checked", String(isSelected));
      if (methodId !== null) control.tabIndex = isSelected ? 0 : -1;
      el.classList.toggle("chosen", isSelected);
    }
    // The chosen method's own look on a private page (`payment-chosen`).
    el.toggleAttribute("data-chosen", isSelected);
    el.querySelector(".check-dot")?.classList.toggle("hidden", !isSelected);
    details?.classList.toggle("hidden", !isSelected);
  });
}

/** How many tiles share a row of the grid as it is laid out now (1 for the list, and on a phone). */
function tilesPerRow(controls: readonly HTMLElement[]): number {
  const top = (control: HTMLElement) => control.getBoundingClientRect().top;
  const first = controls[0];
  if (!first) return 1;
  return Math.max(1, controls.filter((control) => Math.abs(top(control) - top(first)) < 1).length);
}

/**
 * Arrow keys, Home and End move the choice, as a radiogroup does, along what
 * the buyer sees: in the list Down and Up step through the rows; in tiles
 * Down and Up move a row (and stay put on the top or bottom row), the start and end arrows one tile; and the start
 * and end arrows follow the page's direction (in right-to-left, Left is next).
 */
export function handlePaymentChoiceKeyDown(
  event: KeyboardEvent,
  /** Chooses the method a key moved to: the page's own choose (a click by default). */
  choose: (control: HTMLButtonElement) => void = (control) => control.click(),
): void {
  const keys = ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End"];
  if (!keys.includes(event.key)) return;

  const cards = Array.from(document.querySelectorAll<HTMLButtonElement>(".payment-method-control"));
  const current = event.currentTarget as HTMLButtonElement;
  const currentIndex = cards.indexOf(current);
  if (currentIndex === -1 || cards.length === 0) return;

  event.preventDefault();
  const tiles = current.closest<HTMLElement>("[data-payment-choices]")?.dataset.paymentChoices === "tiles";
  const columns = tiles ? tilesPerRow(cards) : 1;
  const rtl = current.closest("[dir]")?.getAttribute("dir") === "rtl";
  const forward = rtl ? "ArrowLeft" : "ArrowRight";
  const wrap = (index: number) => (index + cards.length) % cards.length;
  let nextIndex: number;
  if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = cards.length - 1;
  else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    // The list wraps, as a radiogroup does. Tiles move straight up or down, and at the top
    // or bottom row (no tile above or below) the choice stays where it is.
    const step = event.key === "ArrowDown" ? 1 : -1;
    if (columns === 1) nextIndex = wrap(currentIndex + step);
    else {
      nextIndex = currentIndex + step * columns;
      if (nextIndex < 0 || nextIndex >= cards.length) return;
    }
  } else {
    nextIndex = wrap(currentIndex + (event.key === forward ? 1 : -1));
  }

  // A key that lands where it is (Home on the first) chooses nothing anew.
  if (nextIndex === currentIndex) return;
  const next = cards[nextIndex];
  if (!next) return;
  next.focus();
  choose(next);
}
