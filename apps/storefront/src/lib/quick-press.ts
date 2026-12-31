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
