// The real-user measurement beacon: Largest Contentful Paint, Interaction to
// Next Paint and Cumulative Layout Shift of one page view, sent once when the
// page is hidden to POST /api/rum (pages/api/rum.ts). Loaded after the page
// has loaded and the browser is idle (rum-schedule.ts), for a sample of views.
//
// A report holds the page type (the route's kind, written by the layout), a
// device class from the viewport width, the connection's effective type, and
// the three numbers: no URL, query, id, cookie or buyer value, and nothing
// that tells two page views of one buyer apart. It is held back unless the
// buyer's analytics consent allows it, the same gate as every other beacon
// (lib/tracking/consent.ts). The formulas follow the web-vitals library's
// (session-windowed CLS, p98 of interactions for INP) without its weight.
import { consentAllows } from "@/lib/tracking/consent";
import { RUM_ENDPOINT, rumConnection, rumDevice, type RumPageType, type RumReport } from "@scalius/shared/rum";

interface ShiftEntry { value: number; hadRecentInput: boolean; startTime: number }
interface InteractionEntry { interactionId?: number; duration: number }

/** Cumulative Layout Shift: the worst session window (shifts under 1 s apart, at most 5 s long); input-caused shifts do not count. */
export function createClsTracker() {
  let worst = 0;
  let current = 0;
  let windowStart = 0;
  let last = 0;
  return {
    add(entry: ShiftEntry): void {
      if (entry.hadRecentInput) return;
      if (current > 0 && entry.startTime - last < 1_000 && entry.startTime - windowStart < 5_000) {
        current += entry.value;
      } else {
        current = entry.value;
        windowStart = entry.startTime;
      }
      last = entry.startTime;
      if (current > worst) worst = current;
    },
    value: () => worst,
  };
}

/** How many of the slowest interactions are kept: enough for the 98th percentile of up to 500 of them. */
const SLOWEST_KEPT = 10;

/**
 * Interaction to Next Paint: the slowest interaction, or for a page with many
 * the 98th percentile (one outlier per 50 interactions is ignored). An
 * interaction is every event sharing an `interactionId`; ids only grow.
 */
export function createInpTracker() {
  const slowest = new Map<number, number>();
  let newest = 0;
  let interactions = 0;
  return {
    add(entry: InteractionEntry): void {
      const id = entry.interactionId;
      if (!id) return;
      if (id > newest) {
        newest = id;
        interactions += 1;
      }
      const known = slowest.get(id);
      if (known !== undefined) {
        if (entry.duration > known) slowest.set(id, entry.duration);
      } else if (slowest.size < SLOWEST_KEPT) {
        slowest.set(id, entry.duration);
      } else {
        let fastest = id;
        let fastestDuration = entry.duration;
        for (const [key, duration] of slowest) {
          if (duration < fastestDuration) {
            fastest = key;
            fastestDuration = duration;
          }
        }
        if (fastest !== id) {
          slowest.delete(fastest);
          slowest.set(id, entry.duration);
        }
      }
    },
    /** `known` is the browser's own interaction count, which also counts the fast ones the observer never reports. */
    value(known = 0): number | null {
      if (slowest.size === 0) return known > 0 ? 0 : null;
      const sorted = [...slowest.values()].sort((a, b) => b - a);
      const count = Math.max(interactions, known);
      return sorted[Math.min(sorted.length - 1, Math.floor(count / 50))]!;
    },
  };
}

/** The report for what was measured, or null when nothing was. */
export function buildReport(
  page: RumPageType,
  viewportWidth: number,
  connection: unknown,
  metrics: { lcp: number | null; inp: number | null; cls: number | null },
): RumReport | null {
  const report: RumReport = { page, device: rumDevice(viewportWidth), connection: rumConnection(connection) };
  if (metrics.lcp !== null) report.lcp = Math.round(metrics.lcp);
  if (metrics.inp !== null) report.inp = Math.round(metrics.inp);
  if (metrics.cls !== null) report.cls = Math.round(metrics.cls * 10_000) / 10_000;
  return report.lcp === undefined && report.inp === undefined && report.cls === undefined ? null : report;
}

/** Starts the observers and the one send. Safe to call twice; does nothing where the browser lacks the APIs. */
export function installRum(): void {
  const page = document.documentElement.dataset.rumPage as RumPageType | undefined;
  if (!page || document.prerendering || typeof PerformanceObserver === "undefined") return;
  if ((window as { __scaliusRumInstalled?: boolean }).__scaliusRumInstalled) return;
  (window as { __scaliusRumInstalled?: boolean }).__scaliusRumInstalled = true;

  // A metric measured while the tab was in the background is not what a buyer saw.
  let firstHidden = document.visibilityState === "hidden" ? 0 : Number.POSITIVE_INFINITY;
  for (const entry of performance.getEntriesByType("visibility-state")) {
    if (entry.name === "hidden" && entry.startTime < firstHidden) firstHidden = entry.startTime;
  }

  let lcp: number | null = null;
  let lcpFinal = false;
  const cls = createClsTracker();
  let shifted = false;
  const inp = createInpTracker();

  const observe = (type: string, onEntries: (entries: PerformanceEntry[]) => void, extra: object = {}) => {
    try {
      new PerformanceObserver((list) => onEntries(list.getEntries())).observe({ type, buffered: true, ...extra } as PerformanceObserverInit);
    } catch {
      // The browser does not report this entry type.
    }
  };
  observe("largest-contentful-paint", (entries) => {
    if (lcpFinal) return;
    for (const entry of entries) if (entry.startTime < firstHidden) lcp = entry.startTime;
  });
  observe("layout-shift", (entries) => {
    for (const entry of entries) {
      shifted = true;
      cls.add(entry as unknown as ShiftEntry);
    }
  });
  observe("event", (entries) => {
    for (const entry of entries) inp.add(entry as unknown as InteractionEntry);
  }, { durationThreshold: 40 });

  // The first input ends the page's loading: a later, larger paint is not the page's LCP.
  const finalizeLcp = () => { lcpFinal = true; };
  for (const type of ["keydown", "pointerdown"]) addEventListener(type, finalizeLcp, { once: true, capture: true, passive: true });

  let sent = false;
  const send = () => {
    if (sent) return;
    // A buyer who has not allowed analytics is not measured; a page with no consent banner gates nothing.
    if (!consentAllows("analytics")) return;
    const known = (performance as { interactionCount?: number }).interactionCount ?? 0;
    const report = buildReport(page, window.innerWidth, (navigator as { connection?: { effectiveType?: string } }).connection?.effectiveType, {
      lcp,
      inp: inp.value(known),
      // A browser without layout-shift timing reports no CLS rather than a false zero.
      cls: shifted || "LayoutShift" in window ? cls.value() : null,
    });
    if (!report) return;
    sent = true;
    const body = JSON.stringify(report);
    if (!navigator.sendBeacon?.(RUM_ENDPOINT, body)) {
      fetch(RUM_ENDPOINT, { method: "POST", body, keepalive: true, credentials: "omit" }).catch(() => {});
    }
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (firstHidden === Number.POSITIVE_INFINITY) firstHidden = performance.now();
      send();
    }
  });
  addEventListener("pagehide", send);
}
