// The header's behaviour: it marks the shell once the page scrolls (the
// header over a photo turns solid, the sticky one gains its shadow), turns the
// announcements every five seconds, and keeps the keyboard out of the page
// behind the open phone menu. The menu itself is a native popover: Escape, a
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

  const items = [...element.querySelectorAll<HTMLElement>(".noor-announce > li")];
  let shown = 0;
  const timer = items.length > 1 ? setInterval(() => {
    if (document.hidden || items[shown]!.matches(":hover") || items[shown]!.contains(document.activeElement)) return;
    shown = (shown + 1) % items.length;
    items.forEach((item, index) => { item.inert = index !== shown; });
  }, TURN_MS) : undefined;

  return () => {
    mounted.abort();
    clearInterval(timer);
  };
});
