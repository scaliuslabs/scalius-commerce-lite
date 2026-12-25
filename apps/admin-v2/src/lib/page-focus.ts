/**
 * Focus moved to the page by code, not by the merchant (a save or discard
 * returning focus, a dialog closing onto nothing): the page region takes it
 * without drawing the focus ring around the whole canvas. Browsers match
 * `:focus-visible` on a programmatic focus that no pointer preceded (a page
 * just loaded), so the region is marked `data-quiet-focus` until it blurs
 * (global.css). Keyboard users still get the ring: Tab onto the region, or
 * the "Skip to content" link, focus it without the mark.
 */
export const PAGE_REGION_ID = "admin-main-scroll";

export function focusPageQuietly(): void {
  const page = document.getElementById(PAGE_REGION_ID);
  if (page) focusQuietly(page);
}

/** The same for one section of the page (a card whose button did its work and went). */
export function focusQuietly(region: HTMLElement): void {
  const reachable = region.hasAttribute("tabindex");
  if (!reachable) region.tabIndex = -1;
  region.setAttribute("data-quiet-focus", "");
  region.addEventListener("blur", () => {
    region.removeAttribute("data-quiet-focus");
    if (!reachable) region.removeAttribute("tabindex");
  }, { once: true });
  region.focus({ preventScroll: true });
}
