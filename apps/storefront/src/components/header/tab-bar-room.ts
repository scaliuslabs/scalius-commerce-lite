/**
 * The room kept free for the phone's tabs is the bar's own height, never a number beside it: its labels take a second
 * line in one language and not in the other, a theme draws larger chips, a buyer sets larger letters. Everything that
 * keeps clear of the bar reads `--mobile-tabs-reserve` (MobileTabBar.astro); a bar that is not drawn leaves the
 * stylesheet's own.
 */
export function keepTabBarRoom(root: Document): void {
  const bar = root.getElementById("mobile-tab-bar");
  if (!bar || typeof ResizeObserver === "undefined") return;
  new ResizeObserver(() => {
    const height = Math.ceil(bar.getBoundingClientRect().height);
    const { style } = root.documentElement;
    if (height > 0) style.setProperty("--mobile-tabs-reserve", `${height}px`);
    else style.removeProperty("--mobile-tabs-reserve");
  }).observe(bar);
}
