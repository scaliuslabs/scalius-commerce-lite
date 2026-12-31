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
