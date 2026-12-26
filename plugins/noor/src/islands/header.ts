// The header's behaviour: it marks the shell once the page scrolls (the
// header over a photo turns solid, the sticky one gains its line), turns the
// announcements above it once round, answers the buyer's press on the bag's
// count, and keeps the keyboard out of the page behind the open phone menu. The menu itself is a native popover: Escape, a
// press outside and the focus going back to its button are the browser's.
import { defineIsland } from "@scalius/plugin-sdk/island";

const TURN_MS = 5000;

export default defineIsland((element) => {
  const shell = element.closest<HTMLElement>(".noor-header-shell");
  if (!shell) return;
  const mounted = new AbortController();
  const { signal } = mounted;

  const mark = () => shell.toggleAttribute("data-scrolled", window.scrollY > 8);
  mark();
  window.addEventListener("scroll", mark, { passive: true, signal });

  const drawer = shell.querySelector<HTMLElement>("#noor-drawer");
  drawer?.addEventListener("toggle", (event) => {
    if ((event as ToggleEvent).newState === "open") drawer.querySelector("button")?.focus();
  }, { signal });
  drawer?.addEventListener("focusout", ({ relatedTarget }) => {
    // Tab past either end leaves the menu, so it closes.
    if (relatedTarget && !drawer.contains(relatedTarget as Node)) drawer.hidePopover();
  }, { signal });

  // The count answers a buyer who added something, never the page that fills it in.
  const count = shell.querySelector<HTMLElement>(".noor-cart-count");
  const watch = count && new MutationObserver(() => count.toggleAttribute("data-changed", navigator.userActivation?.hasBeenActive ?? false));
  watch?.observe(count!, { childList: true, characterData: true, subtree: true });
  count?.addEventListener("animationend", () => count.removeAttribute("data-changed"), { signal });

  // One round, so every announcement is seen and then the page is still. A touch keeps the one it lands on.
  const items = [...document.querySelectorAll<HTMLElement>(".noor-announce > li")];
  let turns = 0;
  const timer = items.length > 1 ? setInterval(() => {
    const shown = items[turns % items.length]!;
    if (document.hidden || shown.matches(":hover") || shown.contains(document.activeElement)) return;
    turns += 1;
    items.forEach((item, index) => { item.inert = index !== turns % items.length; });
    if (turns === items.length) clearInterval(timer);
  }, TURN_MS) : undefined;
  items[0]?.parentElement!.addEventListener("pointerdown", () => clearInterval(timer), { signal });

  return () => {
    mounted.abort();
    watch?.disconnect();
    clearInterval(timer);
  };
});
