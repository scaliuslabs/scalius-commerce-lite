/**
 * A sticky column taller than the window (a buy box beside a long gallery):
 * plain `position: sticky; top` would pin its top and hide its end until the
 * photos run out. Here the column scrolls with the page until its end is in
 * view, stays there while the buyer keeps scrolling down, and scrolls back
 * with the page on the way up until its top is pinned again (Shopify
 * Horizon's sticky content, the classic "sticky sidebar").
 *
 * Contract: `[data-sticky-column]` elements with `position: sticky` write
 * their top as `calc(<offset> + var(--sticky-column-shift, 0px))`. This sets
 * the shift (0 or negative px). A column that fits the window keeps 0, so it
 * behaves as before. Only scrolling moves it: a part that opens or closes
 * inside it leaves its top, and the pressed control, where they are (at the end
 * of what stands beside it, where the page itself held it higher, too). Each
 * scroll frame does arithmetic and one style write; sizes are read only at a
 * press, and when the column or the window resizes. The keyboard is the one
 * other hand: the browser scrolls the page to what has the focus, the column
 * moves on with that scroll, and what it carried out of the window comes back.
 */

const GAP_PX = 16;
/** The bar over the window's foot while the buy buttons are out of sight: the column they stand in ends above it, where it does not fit the window. */
const FOOT_BAR = "[data-buy-bar] > *";
const SHIFT = "--sticky-column-shift";
const RESTS = "data-bar-rests";

type Column = { element: HTMLElement; offset: number; height: number; shift: number; sticky: boolean; pressedAt: number | null; gap: number };

/** The next shift for a scroll by `delta`: between "end in view" and 0 (top pinned). A column that has become shorter comes back as far as one scrolls. */
export function nextStickyShift(column: Pick<Column, "offset" | "height" | "shift">, delta: number, viewport: number, gap = GAP_PX): number {
  const lowest = Math.min(0, viewport - gap - column.offset - column.height);
  if (column.shift < lowest) return Math.min(lowest, column.shift + Math.abs(delta));
  return Math.max(lowest, Math.min(0, column.shift - delta));
}

/** The shift that brings `top`..`bottom` (as they stand now) between the column's own top and the window's foot, its start first. */
export function focusedStickyShift(column: Pick<Column, "offset" | "height" | "shift">, top: number, bottom: number, viewport: number, gap = GAP_PX): number {
  const lowest = Math.min(0, viewport - gap - column.offset - column.height);
  const move = top < column.offset ? column.offset - top : bottom > viewport - gap ? Math.max(viewport - gap - bottom, column.offset - top) : 0;
  return Math.max(Math.min(lowest, column.shift), Math.min(0, column.shift + move));
}

/** Whether the bar at the column's foot would lie on the field that has the focus: judged as it sticks, whatever it does now. */
export function restBar(column: HTMLElement, focused: Element | null): void {
  const bar = column.querySelector("[data-buy-row]");
  column.removeAttribute(RESTS);
  if (!bar || !focused || bar.contains(focused) || !column.contains(focused)) return;
  const field = focused.getBoundingClientRect();
  const foot = bar.getBoundingClientRect();
  if (field.bottom > foot.top && field.top < foot.bottom) column.setAttribute(RESTS, "");
}

export function installStickyColumns(doc: Document = document): () => void {
  const view = doc.defaultView;
  const elements = Array.from(doc.querySelectorAll<HTMLElement>("[data-sticky-column]"));
  if (!view || elements.length === 0) return () => {};
  const columns: Column[] = elements.map((element) => ({ element, offset: 0, height: 0, shift: 0, sticky: false, pressedAt: null, gap: GAP_PX }));
  const write = (column: Column, shift: number) => {
    if (shift === column.shift) return;
    column.shift = shift;
    if (shift === 0) column.element.style.removeProperty(SHIFT);
    else column.element.style.setProperty(SHIFT, `${shift}px`);
  };
  const measure = (column: Column) => {
    const style = view.getComputedStyle(column.element);
    column.sticky = style.position === "sticky";
    // The resolved top includes the current shift; the offset is the theme's own.
    column.offset = (Number.parseFloat(style.top) || 0) - column.shift;
    column.height = column.element.getBoundingClientRect().height;
    const under = column.element.querySelector("[data-buy-row]") && column.offset + column.height > view.innerHeight - GAP_PX;
    column.gap = GAP_PX + (under ? doc.querySelector<HTMLElement>(FOOT_BAR)?.offsetHeight ?? 0 : 0);
    if (!column.sticky) write(column, 0);
    // A press made it shorter, and it slid down into the room it left: up again to where it stood.
    else if (column.pressedAt !== null) {
      const slid = column.element.getBoundingClientRect().top - column.pressedAt;
      if (slid > 0.5) write(column, column.shift + Math.min(0, column.pressedAt - column.offset - column.shift));
    }
  };
  let lastY = view.scrollY;
  let frame = 0;
  const onScroll = () => {
    if (frame) return;
    frame = view.requestAnimationFrame(() => {
      frame = 0;
      const delta = view.scrollY - lastY;
      lastY = view.scrollY;
      for (const column of columns) {
        column.pressedAt = null;
        if (column.sticky) write(column, nextStickyShift(column, delta, view.innerHeight, column.gap));
      }
    });
  };
  const over = new AbortController();
  const remeasure = () => columns.forEach(measure);
  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(remeasure);
  columns.forEach((column) => {
    measure(column);
    resize?.observe(column.element);
    column.element.addEventListener("focusin", (event) => {
      const focused = event.target as HTMLElement;
      // Once the browser's own scroll to it, and the column's answer to that scroll, are through.
      view.requestAnimationFrame(() => view.requestAnimationFrame(() => {
        if (doc.activeElement !== focused) return;
        if (column.sticky && focused.matches(":focus-visible")) {
          const { top, bottom } = focused.getBoundingClientRect();
          write(column, focusedStickyShift(column, top, bottom, view.innerHeight, column.gap));
        }
        restBar(column.element, focused);
      }));
    }, { signal: over.signal });
    column.element.addEventListener("focusout", (event) => {
      if (!column.element.contains(event.relatedTarget as Node | null)) restBar(column.element, null);
    }, { signal: over.signal });
    column.element.addEventListener("click", () => { column.pressedAt = column.element.getBoundingClientRect().top; }, { capture: true, signal: over.signal });
  });
  view.addEventListener("scroll", onScroll, { passive: true });
  view.addEventListener("resize", remeasure, { passive: true });
  return () => {
    if (frame) view.cancelAnimationFrame(frame);
    resize?.disconnect();
    over.abort();
    view.removeEventListener("scroll", onScroll);
    view.removeEventListener("resize", remeasure);
    columns.forEach((column) => write(column, 0));
  };
}
