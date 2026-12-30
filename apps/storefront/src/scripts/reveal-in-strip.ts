/**
 * Shows `item` in the strip it stands in (thumbnails beside or below a photo) and never moves the page:
 * `scrollIntoView` scrolls every box around the item, so a choice whose thumbnail stands below the fold took the page
 * away under the buyer's pointer.
 */
export function revealInStrip(item: HTMLElement, behavior: ScrollBehavior = "auto"): void {
  const page = item.ownerDocument.body;
  let strip = item.parentElement;
  while (strip && strip !== page && strip.scrollWidth <= strip.clientWidth + 1 && strip.scrollHeight <= strip.clientHeight + 1) strip = strip.parentElement;
  if (!strip || strip === page || !/auto|scroll/.test(`${getComputedStyle(strip).overflowX} ${getComputedStyle(strip).overflowY}`)) return;
  const box = strip.getBoundingClientRect();
  const rect = item.getBoundingClientRect();
  const left = outside(rect.left - box.left, rect.right - box.right);
  const top = outside(rect.top - box.top, rect.bottom - box.bottom);
  if (left !== 0 || top !== 0) strip.scrollBy({ left, top, behavior });
}

/** How far a side of the item stands out of the strip: its start first, when it is longer than the strip. */
const outside = (start: number, end: number): number => (start < 0 ? start : end > 0 ? Math.min(end, start) : 0);
