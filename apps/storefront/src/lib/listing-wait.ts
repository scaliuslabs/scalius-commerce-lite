// A listing's choice opens a new document. On a slow line the old one stood
// there unchanged and the choice looked lost: ListingWait.astro shows and says
// that the answer is on its way.

/** Words only for a wait worth hearing about. */
const SAY_AFTER_MS = 500;

/** From a choice until the next page is there. */
export function showListingWait(): void {
  const wait = document.querySelector<HTMLElement>("[data-listing-wait]");
  const words = wait?.querySelector("[role=status]");
  if (!wait || !words) return;
  document.documentElement.setAttribute("data-listing-waits", "");
  const timer = window.setTimeout(() => { words.textContent = wait.dataset.listingWait ?? ""; }, SAY_AFTER_MS);
  // Back from the next page, the browser may show this one as it was left.
  window.addEventListener("pageshow", () => {
    window.clearTimeout(timer);
    document.documentElement.removeAttribute("data-listing-waits");
    words.textContent = "";
  }, { once: true });
}

let watching = false;

/** The listing's own links (a chip, an applied filter, a page number) wait as its controls do. */
export function watchListingLinks(): void {
  if (watching) return;
  watching = true;
  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("main a[href]") : null;
    if (!link || (link.target && link.target !== "_self")) return;
    if (link.origin === location.origin && link.pathname === location.pathname && link.search !== location.search) showListingWait();
  });
}
