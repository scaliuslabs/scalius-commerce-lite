/**
 * The cart page's first showing of a cart with lines, and the apps' blocks that land after it (the cart check's
 * answer). What stands under a part that is still to come is not drawn before it, or its arrival moves it (a layout
 * shift):
 *
 * - while the page loads its lines, nothing that follows the lines or the summary in the page's order is drawn (the
 *   style in pages/cart.astro, at every width and under every arrangement), and of a form that stands beside the lines
 *   what follows an app's block in it keeps its room unseen;
 * - only where the store has an active app that draws one of the page's blocks (`CART_RESERVED_SLOTS`, named by the
 *   layout's `buyerUiSlots` on the page root's `data-app-blocks`) does the first showing wait, at most
 *   `FIRST_REVEAL_WAIT_MS`, for the check's blocks; a store with no such app never waits;
 * - each block's height is remembered with the stored cart (`CART_BLOCK_HEIGHTS_KEY`), and a later view reserves it
 *   before the lines show: when every block's room is known, the first showing does not wait at all.
 */

/** The cart page's app slots, in the cart and in its form: their blocks land with the cart check, after the first paint. */
export const CART_RESERVED_SLOTS = ["cart.line.after", "cart.page.summary", "cart.page.below", "checkout.contact.after", "checkout.delivery.after"] as const;

/**
 * The longest the first showing waits for the check's blocks; the wait ends the moment the check answers or fails. A
 * first view knows no block's room (nothing is remembered yet, and the server renders the page without the buyer's
 * lines), so the lines show with their blocks or the blocks move them. 1200ms is the phone LCP budget the storefront's
 * performance script holds it to: a first view is never held past it, and beyond it a one-time shift on a first view
 * is accepted. A later view reserves each block's remembered room and does not wait at all.
 */
export const FIRST_REVEAL_WAIT_MS = 1200;

/** Beside the stored cart (`cart:v3`): each block's last drawn height, by slot and, for a line's, its line key. */
export const CART_BLOCK_HEIGHTS_KEY = "cart:v3:block-heights";

/** The page's slots the store's active apps draw a block at (the page root's `data-app-blocks`); none in a store with no such app. */
const slotsOf = (root: HTMLElement) => root.closest<HTMLElement>("[data-app-blocks]")?.dataset.appBlocks?.split(" ") ?? [];

/** Whether this page's store draws an app block on it: the first showing may wait. */
export const cartHasAppBlocks = (root: HTMLElement): boolean => slotsOf(root).length > 0;

function mounts(root: HTMLElement): HTMLElement[] {
  const slots = slotsOf(root);
  return [...root.querySelectorAll<HTMLElement>("[data-buyer-ui-target]")]
    .filter((mount) => slots.includes(mount.dataset.buyerUiTarget ?? ""));
}

const keyOf = (mount: HTMLElement) => mount.dataset.buyerUiLine ? `${mount.dataset.buyerUiTarget}|${mount.dataset.buyerUiLine}` : mount.dataset.buyerUiTarget!;

function readHeights(): Record<string, number> {
  try {
    const value = JSON.parse(localStorage.getItem(CART_BLOCK_HEIGHTS_KEY) ?? "null") as unknown;
    return value && typeof value === "object" ? value as Record<string, number> : {};
  } catch {
    return {};
  }
}

/** Whether the remembered rooms hold until the check's blocks are drawn (lines drawn again meanwhile take them too). */
let reserving = false;

/**
 * Reserves each block's last known room before the lines show (a mount with none known keeps what it has); true when
 * every mount's room is known, so the lines can show at once.
 */
export function reserveKnownBlockHeights(root: HTMLElement): boolean {
  reserving = true;
  const heights = readHeights();
  let known = true;
  for (const mount of mounts(root)) {
    const height = heights[keyOf(mount)];
    if (typeof height !== "number" || !Number.isFinite(height) || height < 0) {
      known = false;
      continue;
    }
    if (height === 0) continue;
    mount.hidden = false;
    mount.style.minHeight = `${Math.min(height, 4000)}px`;
    mount.dataset.blockReserved = "";
  }
  return known;
}

/** Lines drawn again before the check's blocks land (the check's answer redraws them) keep their reserved room. */
export function keepReservedBlockHeights(root: HTMLElement): void {
  if (reserving) reserveKnownBlockHeights(root);
}

/** Once the blocks are drawn: the reserved room goes, and each block's height is remembered for the next view. */
export function settleBlockHeights(root: HTMLElement): void {
  reserving = false;
  const heights: Record<string, number> = {};
  for (const mount of mounts(root)) {
    if (mount.dataset.blockReserved !== undefined) {
      mount.style.minHeight = "";
      delete mount.dataset.blockReserved;
      if (mount.childElementCount === 0) mount.hidden = true;
    }
    heights[keyOf(mount)] = mount.hidden || mount.childElementCount === 0 ? 0 : Math.round(mount.getBoundingClientRect().height);
  }
  try {
    localStorage.setItem(CART_BLOCK_HEIGHTS_KEY, JSON.stringify(heights));
  } catch {
    // Storage full or refused: the next view waits a moment again.
  }
}
