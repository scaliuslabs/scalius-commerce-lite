/**
 * Keeps a keyboard or screen-reader user's place. When the control they
 * pressed goes away with its own action ("Confirm order", a removed photo, a
 * wizard step, a row opened from a list), the browser drops the focus on the
 * document and says nothing: the next Tab starts from the top. Here the
 * focus goes, in this order,
 *
 * - back to the same control, when it was only switched off while it worked;
 * - to the control that took its place under the same `data-focus-key`
 *   (a menu item's handle after a move);
 * - to the card it stood in, or the page: read out and next to what was
 *   pressed, never to another button, which a second Enter would press.
 *
 * A pointer user's focus is left alone. It also says a new page's title,
 * which a page change without a load does not. Loaded after the first paint
 * (shell-after-paint.ts).
 */
import { focusPageQuietly, focusQuietly, PAGE_REGION_ID } from "./page-focus";

const SECTION = '[data-slot="card"], [role="dialog"], [role="alertdialog"]';
const usable = (element: HTMLElement) =>
  element.isConnected && !element.matches(":disabled, [inert] *") && element.closest("[hidden]") === null;

/** How long a control with a `data-focus-key` may take to be drawn again. */
const HEIR_WAIT_MS = 2_000;

export function keepFocus(doc: Document = document): () => void {
  let last: HTMLElement | null = null;
  /** Where `last` stood, nearest first: what is left of it says where to go. */
  let trail: HTMLElement[] = [];
  let queued = false;
  let lostAt = 0;

  const nothingFocused = () => doc.activeElement === null || doc.activeElement === doc.body;
  const check = () => {
    queued = false;
    if (!last || !nothingFocused()) return;
    // Switched off while it works: it gets the focus back when it is on again.
    if (last.isConnected && !usable(last)) return;
    if (last.isConnected) return last.focus({ preventScroll: true });
    const key = last.dataset.focusKey;
    const heir = key ? doc.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) : null;
    if (heir) return heir.focus({ preventScroll: true });
    // It is drawn again once the change is saved and read back: wait for it before settling for its card.
    if (key && lostAt === 0) {
      lostAt = Date.now();
      setTimeout(check, HEIR_WAIT_MS);
    }
    if (key && Date.now() - lostAt < HEIR_WAIT_MS) return;
    const section = trail.find((element) => element.isConnected && element.matches(SECTION));
    last = null;
    if (section) focusQuietly(section);
    else focusPageQuietly();
  };
  const changed = () => {
    if (queued || !last || !nothingFocused()) return;
    queued = true;
    requestAnimationFrame(check);
  };
  const focused = (event: Event) => {
    const target = event.target as HTMLElement;
    last = target.id === PAGE_REGION_ID ? null : target;
    lostAt = 0;
    trail = [];
    for (let up = target.parentElement; up; up = up.parentElement) trail.push(up);
  };
  // A press on the page's blank parts, and every pointer user, lets the focus go on purpose.
  const pointed = () => { last = null; };

  doc.addEventListener("focusin", focused);
  doc.addEventListener("pointerdown", pointed, true);
  const watcher = new MutationObserver(changed);
  watcher.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "hidden", "inert"] });

  const spoken = doc.createElement("p");
  spoken.className = "sr-only";
  spoken.setAttribute("role", "status");
  doc.body.append(spoken);
  let title = doc.title;
  const titles = new MutationObserver(() => {
    if (doc.title === title) return;
    title = doc.title;
    spoken.textContent = title;
  });
  titles.observe(doc.head, { childList: true, subtree: true, characterData: true });

  return () => {
    doc.removeEventListener("focusin", focused);
    doc.removeEventListener("pointerdown", pointed, true);
    watcher.disconnect();
    titles.disconnect();
    spoken.remove();
  };
}
