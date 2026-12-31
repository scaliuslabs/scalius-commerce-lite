/**
 * From a card to its product: the pressed photo grows into the product's own,
 * and the rest of the page changes under it. The browser moves it (view
 * transitions between documents, in every browser since December 2026); one
 * that can't, and a buyer who asked for less motion, get the page at once.
 * Only on public pages: a page that takes an order never waits for a picture.
 */
export const PHOTO_MOVE = "product-photo";

/** The head's own style on a public page: the crossfade is shorter than a glance, the photo's way a little longer. */
export const PAGE_MOVE_CSS = "@media (prefers-reduced-motion:no-preference){@view-transition{navigation:auto}"
  + "::view-transition-old(root),::view-transition-new(root){animation-duration:120ms}"
  + `::view-transition-group(${PHOTO_MOVE}){animation-duration:260ms;animation-timing-function:cubic-bezier(.2,0,0,1)}`
  + `::view-transition-image-pair(${PHOTO_MOVE}){overflow:clip}`
  + `::view-transition-old(${PHOTO_MOVE}),::view-transition-new(${PHOTO_MOVE}){block-size:100%;object-fit:cover}}`;

/** Names the photo of the card that leads to the next page, for the length of the move. */
export function bindPhotoMove(): void {
  window.addEventListener("pageswap", (event) => {
    const { activation, viewTransition } = event as PageSwapEvent;
    const to = activation?.entry.url;
    if (!viewTransition || !to) return;
    const { pathname } = new URL(to);
    const seen = (photo: Element) => { const { top, bottom } = photo.getBoundingClientRect(); return bottom > 0 && top < innerHeight; };
    const photo = [...document.querySelectorAll<HTMLAnchorElement>(".product-card-link")].filter((link) => link.pathname === pathname)
      .map((link) => link.closest(".product-card")?.querySelector<HTMLElement>(".product-card-photo"))
      .find((each) => each && seen(each));
    if (!photo) return;
    // A product's page has a photo of that name already: one at a time.
    const named = [...document.querySelectorAll<HTMLElement>("[data-gallery-photo]")];
    for (const each of named) each.style.viewTransitionName = "none";
    photo.style.viewTransitionName = PHOTO_MOVE;
    // Back from the next page finds this one as it stood.
    void viewTransition.finished.finally(() => { for (const each of [photo, ...named]) each.style.removeProperty("view-transition-name"); });
  });
}
