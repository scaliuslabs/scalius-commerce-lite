// The cart and the checkout draw their parts again after each answer, which
// replaces the very button the buyer just pressed: the focus fell to <body>
// and the next press did nothing. `redraw` leaves the focus on the same
// control; check-source-policies.mjs refuses a raw replacement there.

/** One drawn item among its neighbours: a cart line, a delivery option, an add-on row, a chip. */
const ITEM = "[data-line-key],[data-rate-id],[data-add-on-key],[data-item-key]";

/**
 * What a control is, and whose: never its label or its next quantity, which each press changes. A stepper's button is
 * its side, not its call: its first one removes at one piece and lowers above it, and counting calls gave plus's focus to minus.
 */
function identity(control: Element): string {
  const { lineKey, rateId, addOnKey, itemKey } = control.closest<HTMLElement>(ITEM)?.dataset ?? {};
  const side = ["data-stepper-less", "data-stepper-more"].find((name) => control.hasAttribute(name));
  return [lineKey, rateId, addOnKey, itemKey, control.id, side ?? control.getAttribute("data-cart-call")].join("\n");
}

/**
 * Notes the control in `root` that has the focus; the returned function, called once `root` is drawn again, focuses
 * it there. When it is gone (its line was removed) the focus stands on `root`, where Enter does nothing and Tab goes
 * on from.
 */
export function holdFocus(root: HTMLElement): () => void {
  const held = document.activeElement;
  if (!held || held === root || !root.contains(held)) return () => {};
  const is = identity(held);
  const alike = () => [...root.querySelectorAll<HTMLElement>(held.tagName)].filter((control) => identity(control) === is);
  const at = alike().indexOf(held as HTMLElement);
  return () => {
    let next = alike()[at];
    if (!next) {
      // An emptied part is hidden next: the page's own content stands for it.
      next = root.firstChild ? root : root.closest("main") ?? root;
      next.tabIndex = -1;
      next.style.outline = "none";
    }
    next.focus({ preventScroll: true });
  };
}

/** Replaces what `root` holds and keeps the focus (`holdFocus`). */
export function redraw(root: HTMLElement, content: readonly (Node | string)[]): void {
  const restore = holdFocus(root);
  root.replaceChildren(...content);
  restore();
}

/** The same for markup, every value of which the caller escaped (an HTML sink, listed by check-source-policies.mjs). */
export function redrawHtml(root: HTMLElement, html: string): void {
  const restore = holdFocus(root);
  root.innerHTML = html;
  restore();
}
