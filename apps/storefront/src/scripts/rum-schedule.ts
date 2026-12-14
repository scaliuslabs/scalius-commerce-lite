// Real-user performance measurement starts here, and costs a page view nothing
// it can see: nine views in ten do nothing, and the tenth fetches the beacon
// (rum-beacon.ts) only once the page has loaded and the browser is idle. The
// beacon's observers are all `buffered`, so starting late loses no entry.

/** The share of page views that report; decided once per view so the endpoint's cost stays flat. */
export const RUM_SAMPLE_RATE = 0.1;

/** The longest the beacon waits for an idle moment after the page has loaded. */
const IDLE_TIMEOUT_MS = 5_000;

export function scheduleRum(random: () => number = Math.random): void {
  // The layout writes the page type only on a page buyers see (not a theme preview or the library).
  if (!document.documentElement.dataset.rumPage) return;
  if (document.prerendering || random() >= RUM_SAMPLE_RATE) return;
  const start = () => {
    const begin = () => void import("./rum-beacon").then((beacon) => beacon.installRum()).catch(() => {});
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(begin, { timeout: IDLE_TIMEOUT_MS });
    else setTimeout(begin, 2_000);
  };
  if (document.readyState === "complete") start();
  else window.addEventListener("load", start, { once: true });
}
