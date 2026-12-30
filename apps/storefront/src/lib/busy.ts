/**
 * A pressed control says that it works (`aria-busy`: its own ring) until
 * everything its press started is done: the line that joins the cart, and
 * the drawer that loads to show it. Each holds it for itself, so the first to
 * finish never takes the sign from the other. Returns what lets go of it.
 */
const held = new WeakMap<Element, number>();

export function holdBusy(control: Element): () => void {
  held.set(control, (held.get(control) ?? 0) + 1);
  control.setAttribute("aria-busy", "true");
  let holds = true;
  return () => {
    if (!holds) return;
    holds = false;
    const left = (held.get(control) ?? 1) - 1;
    held.set(control, left);
    if (left === 0) control.removeAttribute("aria-busy");
  };
}

/** Longer than two quick presses are apart, shorter than a buyer needs to see what came (ms). */
const QUICK_PRESS_MS = 400;

/**
 * For a press whose answer moves the page (what is missing comes into view):
 * the second of two quick ones was meant for what stood there before. It falls
 * on nothing, and the keyboard stays where the answer put it. Keys go on.
 */
export function dropQuickPress(): void {
  const drop = (event: Event) => {
    if (event.type === "click" && (event as MouseEvent).detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const page = window;
  for (const type of ["mousedown", "click"]) {
    page.addEventListener(type, drop, true);
    setTimeout(() => page.removeEventListener(type, drop, true), QUICK_PRESS_MS);
  }
}
